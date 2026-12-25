/**
 * The emails of a launch (plan 9.5, 11.2 E3, 15 Launch gate): everybody who asked to hear of a game
 * gets one once it is on sale. They leave from the lead-mail subdomain, so they are spread over as
 * many hours as the founder says who puts the game on sale. E3 has its own pace (`E3_PER_HOUR`).
 */
export const LAUNCH_MAIL_HOURS = [6, 24, 48, 72] as const;
export type LaunchMailHours = (typeof LAUNCH_MAIL_HOURS)[number];
export const USUAL_LAUNCH_MAIL_HOURS: LaunchMailHours = 24;

/** The fewest an hour while any are left, so that a short list does not wait for a day. */
const FEWEST_AN_HOUR = 100;

/** How many launch emails go in an hour, for a list of `people` spread over `hours`. */
export const launchMailsPerHour = (people: number, hours: number): number =>
  Math.max(FEWEST_AN_HOUR, Math.ceil(people / hours));

/**
 * For how many days after a launch somebody still gets its email who comes back to the list then, as
 * by turning our news on again. After that it is news no more.
 */
export const LAUNCH_NEWS_DAYS = 30;
