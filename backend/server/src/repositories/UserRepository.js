/**
 * Registro (Sesiones 11 y 12). En UNA transacción decide qué hacer con el correo y
 * devuelve { outcome } para que el servicio sepa qué correo enviar:
 *
 *   CREATED          correo nuevo: usuario pendiente + token.
 *   REFRESHED        cuenta existente SIN verificar: se reemplazan contraseña y token.
 *                    Quien se registra al final decide la contraseña. La ventana de 60 s
 *                    frena la inundación de correos pero NO impide que un atacante
 *                    repita el registro con el correo de otra persona: es un riesgo
 *                    abierto que depende de cómo se verifique la cuenta (Sesión 13).
 *   COOLDOWN         cuenta sin verificar con un token de hace menos de 60 s: no se toca.
 *   ALREADY_VERIFIED cuenta verificada: JAMÁS se modifica desde el registro.
 *   UNAVAILABLE      la cuenta desapareció durante la operación: no se hace nada.
 */
async function registerPendingUser({ email, passwordHash, tokenHash, expiresAt }) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const normalized = normalizeEmail(email);

    // ON CONFLICT DO NOTHING: si el correo ya existe no se lanza error 23505,
    // simplemente no se inserta nada y RETURNING devuelve 0 filas.
    // El rol queda en su DEFAULT 'user': ningún dato del cliente decide el rol.
    const inserted = await client.query(
      `INSERT INTO users (email, password_hash)
       VALUES ($1, $2)
       ON CONFLICT (email) DO NOTHING
       RETURNING id`,
      [normalized, passwordHash]
    );

    let outcome = 'CREATED';
    let userId = inserted.rows[0]?.id;

    if (!userId) {
      // FOR UPDATE bloquea la fila hasta el COMMIT/ROLLBACK: dos registros
      // simultáneos del mismo correo se ejecutan uno detrás del otro, no a la vez.
      const { rows } = await client.query(
        'SELECT id, is_verified FROM users WHERE email = $1 FOR UPDATE',
        [normalized]
      );

      if (rows.length === 0) {
        outcome = 'UNAVAILABLE';
      } else if (rows[0].is_verified) {
        outcome = 'ALREADY_VERIFIED';
      } else {
        const recent = await client.query(
          `SELECT 1 FROM verification_tokens
            WHERE user_id = $1 AND created_at > NOW() - make_interval(secs => $2::double precision)
            LIMIT 1`,
          [rows[0].id, REISSUE_COOLDOWN_SECONDS]
        );

        if (recent.rows.length > 0) {
          outcome = 'COOLDOWN';
        } else {
          outcome = 'REFRESHED';
          userId = rows[0].id;
          await client.query('UPDATE users SET password_hash = $2 WHERE id = $1', [userId, passwordHash]);
          await client.query('DELETE FROM verification_tokens WHERE user_id = $1', [userId]);
        }
      }
    }

    if (outcome === 'CREATED' || outcome === 'REFRESHED') {
      await client.query(
        `INSERT INTO verification_tokens (user_id, token_hash, expires_at)
         VALUES ($1, $2, $3)`,
        [userId, tokenHash, expiresAt]
      );
      await client.query('COMMIT');
    } else {
      await client.query('ROLLBACK'); // No hay nada que guardar
    }

    client.release(); // Conexión sana: vuelve al pool
    return { outcome };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {}); // Si algo falla, se deshace TODO
    // release(err) DESCARTA la conexión en lugar de devolverla al pool:
    // si quedó rota, la siguiente petición no la recibirá.
    client.release(err);
    throw err;
  }
}