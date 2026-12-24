-- How often a streamer's chat commands were used, and whether their own bot asked (plan 9.8): the
-- application counts. It deletes no count, and moves none to another code, command or minute.
REVOKE UPDATE, DELETE ON command_hits FROM sp_app;
--> statement-breakpoint
GRANT UPDATE (count, verified) ON command_hits TO sp_app;
