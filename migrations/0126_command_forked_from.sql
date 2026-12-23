-- A server's own copy of a built-in command.
--
-- A superadmin editing a built-in from a server's dashboard changes only that
-- server: the built-in is copied into the server as an ordinary command (this
-- column holds the built-in's id), and the built-in is switched off there so
-- Discord does not list the name twice. Deleting the copy switches the built-in
-- back on. NULL for every other command.

ALTER TABLE commands ADD COLUMN forked_from INTEGER;
