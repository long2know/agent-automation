import { createContext, useContext } from "react";
import type { Session } from "../shared/index.js";

export const SessionContext = createContext<Session | null>(null);

export function useSession(): Session {
  const session = useContext(SessionContext);
  if (!session) throw new Error("Session required");
  return session;
}
