/**
 * @sp/integrations/fixtures: outside services as our tests know them. For tests only: nothing that
 * runs in production imports this.
 */
export {
  EVENTSUB,
  EVENTSUB_CALLBACK,
  EVENTSUB_FIXTURE_SECRET,
  FIXTURE_CHANNEL,
  signedEventSub,
  type SignedMessage,
} from './twitch-eventsub';
export {
  TwitchStandIn,
  type KeptSubscription,
  type ListedGame,
  type ListedStream,
} from './twitch-stand-in';
export {
  FIXTURE_YOUTUBE_CHANNEL,
  HubStandIn,
  signedNotice,
  WEBSUB_CALLBACKS,
  WEBSUB_FIXTURE_SECRET,
  webSubCall,
  YOUTUBE_NOTICE,
  type FeedVideo,
  type HubRequest,
  type SignedNotice,
} from './youtube-websub';
export { YouTubeStandIn, type HostedChannel, type HostedVideo } from './youtube-stand-in';
export { StripeStandIn, type NewDispute, type Payment, type SignedEvent } from './stripe-stand-in';
export type { Fee, StandInCard } from './stripe-objects';
