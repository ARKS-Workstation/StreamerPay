-- Who is watched from the start (plan 10.1): the application's own subscription, and the channels
-- proved before now. From here on a sign-in puts its channel on the list itself.
INSERT INTO eventsub_subscriptions (type) VALUES ('user.authorization.revoke');
--> statement-breakpoint
INSERT INTO eventsub_subscriptions (type, creator_id, twitch_user_id)
SELECT t.type, ch.creator_id, ch.platform_channel_id
FROM channels ch
JOIN creators c ON c.id = ch.creator_id AND c.status <> 'closed'
CROSS JOIN (VALUES ('stream.online'), ('stream.offline'), ('channel.update')) AS t (type)
WHERE ch.platform = 'twitch' AND ch.platform_channel_id ~ '^[0-9]{1,20}$';
