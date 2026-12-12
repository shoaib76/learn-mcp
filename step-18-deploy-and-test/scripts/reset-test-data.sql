-- For testing only: empties every login table so you can start again from zero.
-- The tables stay, only the rows go. It cannot be undone.
-- Run it with the Cloudflare CLI, from Git Bash in the step folder. Each stage's D1 ID is in stages.ts:
--   npx cf d1 raw <d1-id> --sql "$(cat scripts/reset-test-data.sql)"
-- Add --local for the copy that `npm run dev` uses. Use it on development or staging, not on production.
-- Children first, then parents, because of the links between tables.
-- It keeps oauthResource (this server's /mcp address) and jwks (the signing keys).
DELETE FROM oauthAccessToken;
DELETE FROM oauthRefreshToken;
DELETE FROM oauthConsent;
DELETE FROM oauthClientResource;
DELETE FROM oauthClientAssertion;
DELETE FROM oauthClient;
DELETE FROM invitation;
DELETE FROM member;
DELETE FROM tenants;
DELETE FROM organization;
DELETE FROM session;
DELETE FROM account;
DELETE FROM verification;
DELETE FROM rateLimit;
DELETE FROM user;
