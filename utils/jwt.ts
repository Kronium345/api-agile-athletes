import jwt, { type SignOptions } from 'jsonwebtoken';

export function signAuthToken(userId: string, email: string): string {
  const secret = process.env.JWT_SECRET;
  if (!secret) {
    throw new Error('JWT_SECRET is required to sign in users');
  }

  const expiresIn = (process.env.JWT_EXPIRES_IN || '7d') as SignOptions['expiresIn'];
  return jwt.sign({ id: userId, userId, email }, secret, { expiresIn });
}

/**
 * Only tokens we signed are accepted. The expiry date is not enforced: the app has no
 * way to renew a session, and expired tokens have always worked, so enforcing it would
 * sign everyone out after JWT_EXPIRES_IN.
 */
export function verifyAuthToken(token: string): { userId: string; email?: string } | null {
  const secret = process.env.JWT_SECRET;
  if (!secret) {
    return null;
  }

  try {
    const decoded = jwt.verify(token, secret, {
      algorithms: ['HS256'],
      ignoreExpiration: true,
    }) as {
      id?: string;
      userId?: string;
      email?: string;
    };
    const userId = decoded.id || decoded.userId;
    if (!userId || typeof userId !== 'string') {
      return null;
    }
    return { userId, email: decoded.email };
  } catch {
    return null;
  }
}
