import 'express';
import 'multer';

declare global {
  namespace Express {
    interface Request {
      user?: { username?: string; [key: string]: unknown };
    }
  }
}

export {};
