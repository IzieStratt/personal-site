-- Add capability hashes used to let anonymous commenters remove their own comments.
-- The raw capability is returned once, on the comment POST response, never stored.
ALTER TABLE comments ADD COLUMN delete_token_hash TEXT;
