/**
 * @sp/api-contract: the game-facing API, v1 (plan 8). The TypeBox schemas and the registry of
 * operations are the source; `openapi.v1.json` is generated from them (`pnpm api:contract`). The
 * api registers its routes from the same registry, so the server and the file cannot differ.
 */
export * from './activation';
export * from './badge';
export * from './errors';
export { openApiDocument, renderOpenApi } from './openapi';
export * from './operations';
export * from './play';
export * from './releases';
export * from './schema';
