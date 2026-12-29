import { NextFunction, Request, Response } from 'express';
import { getUserById } from '../models/user.ts';
import { verifyAuthToken } from '../utils/jwt.ts';

interface AuthenticatedRequest<P = any, ResBody = any, ReqBody = any, ReqQuery = any> extends Request<P, ResBody, ReqBody, ReqQuery> {
  user?: any;
  userId?: string;
}

export async function tryResolveAuthenticatedUser(
  req: AuthenticatedRequest
): Promise<{ user: NonNullable<Awaited<ReturnType<typeof getUserById>>>; userId: string } | null> {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return null;
  }

  const token = authHeader.split(' ')[1];
  const verified = verifyAuthToken(token);
  if (!verified) return null;

  const user = await getUserById(verified.userId);
  if (!user) return null;

  req.user = user;
  req.userId = user.userId;
  return { user, userId: user.userId };
}

async function authenticate(req: AuthenticatedRequest<any, any, any, any>, res: Response, next: NextFunction): Promise<void> {
  console.log('[auth] request received', { path: req.path, method: req.method });

  try {
    const resolved = await tryResolveAuthenticatedUser(req);
    if (!resolved) {
      console.log('[auth] missing or invalid bearer header', { path: req.path });
      res.status(401).json({
        success: false,
        message: 'No token provided',
      });
      return;
    }

    console.log('[auth] authentication successful', {
      path: req.path,
      userId: resolved.userId,
    });
    next();
  } catch (error: any) {
    console.error('[auth] authentication error', {
      path: req.path,
      message: error?.message,
    });
    res.status(401).json({
      success: false,
      message: 'Authentication failed',
    });
  }
}

export { authenticate, type AuthenticatedRequest };

