import { GAME_OPERATION_IDS, GAME_OPERATIONS, type GameOperationId } from '@sp/api-contract';

const ROUTES = GAME_OPERATION_IDS.map((id) => {
  const { method, path } = GAME_OPERATIONS[id];
  return { id, method, pattern: new RegExp(`^${path.replace(/\{(\w+)\}/g, '(?<$1>[^/]+)')}$`) };
});

/** Which operation of the contract a request is for, and the parameters in its path. */
export function findOperation(
  method: string,
  pathname: string,
): { id: GameOperationId; params: Record<string, string> } | null {
  for (const route of ROUTES) {
    const found = route.method === method ? route.pattern.exec(pathname) : null;
    if (found) return { id: route.id, params: { ...found.groups } };
  }
  return null;
}
