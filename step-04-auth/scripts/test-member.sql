-- For manual testing only: puts account B into account A's company as a plain "member".
-- 1. Replace the two emails below with your own two test accounts.
-- 2. Run:  npx wrangler d1 execute learn-mcp-step-04-auth --remote --file scripts/test-member.sql
-- To undo it, run scripts/remove-test-member.sql the same way.
INSERT INTO member (id, organizationId, userId, role, createdAt)
SELECT lower(hex(randomblob(16))), m.organizationId, b.id, 'member', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM user a
  JOIN member m ON m.userId = a.id AND m.role = 'admin'
  JOIN user b ON b.email = 'EMAIL-OF-ACCOUNT-B'
 WHERE a.email = 'EMAIL-OF-ACCOUNT-A';
