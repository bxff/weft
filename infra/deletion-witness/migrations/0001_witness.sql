CREATE TABLE witness_deployment (
    singleton INTEGER NOT NULL PRIMARY KEY CHECK (singleton = 1),
    deployment TEXT NOT NULL CHECK (length(deployment) BETWEEN 1 AND 64)
) STRICT;

CREATE TABLE intents (
    seq INTEGER PRIMARY KEY CHECK (seq > 0),
    subject TEXT NOT NULL UNIQUE CHECK (length(subject) = 64 AND subject NOT GLOB '*[^a-f0-9]*'),
    user_id TEXT NOT NULL CHECK (length(user_id) BETWEEN 39 AND 1024 AND user_id NOT GLOB '*[^A-Za-z0-9_-]*'),
    provider_tag TEXT NOT NULL CHECK (length(provider_tag) = 64 AND provider_tag NOT GLOB '*[^a-f0-9]*')
) STRICT;

CREATE TRIGGER witness_deployment_no_update BEFORE UPDATE ON witness_deployment
BEGIN SELECT RAISE(ABORT, 'witness identity is immutable'); END;

CREATE TRIGGER witness_deployment_no_delete BEFORE DELETE ON witness_deployment
BEGIN SELECT RAISE(ABORT, 'witness identity is immutable'); END;

CREATE TRIGGER intents_no_update BEFORE UPDATE ON intents
BEGIN SELECT RAISE(ABORT, 'witness intents are append-only'); END;

CREATE TRIGGER intents_no_delete BEFORE DELETE ON intents
BEGIN SELECT RAISE(ABORT, 'witness intents are append-only'); END;
