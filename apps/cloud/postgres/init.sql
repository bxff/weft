-- The relay may manage only its own database. Physical backups use the
-- dedicated cluster owner's peer-authenticated socket connection.
CREATE ROLE bun LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
ALTER DATABASE weft OWNER TO bun;
REVOKE CONNECT ON DATABASE postgres FROM PUBLIC;
