/**
 * @sp/overlay: the stream overlay (plan 9.7, design 8.3). The api serves its page, which
 * `@sp/overlay/page` has ready, and answers it by the contract here.
 */
export { Layout, TicketAnswer, TicketRequest } from './contract';
export type { OverlayPage } from './build';
