import type { AuthContext, PublicUser } from './types.js';

export interface AuthProvider {
  isConfigured(): Promise<boolean>;
  login(login: string, password: string, remoteAddress: string): Promise<{ session_id: string; user: PublicUser } | null>;
  authenticate(sessionId: string | undefined): Promise<AuthContext | null>;
  changePassword(sessionId: string, currentPassword: string, newPassword: string): Promise<PublicUser | null>;
  logout(sessionId: string): Promise<void>;
}
