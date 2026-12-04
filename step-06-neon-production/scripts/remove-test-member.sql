-- For manual testing only: takes account B out of account A's company again.
-- Use the same two emails as in test-member.sql, then run:
--   npx wrangler d1 execute learn-mcp-step-06-auth --remote --file scripts/remove-test-member.sql
DELETE FROM member
 WHERE role = 'member'
   AND userId = (SELECT id FROM user WHERE email = 'EMAIL-OF-ACCOUNT-B')
   AND organizationId IN (
     SELECT m.organizationId FROM member m JOIN user a ON a.id = m.userId
      WHERE a.email = 'EMAIL-OF-ACCOUNT-A' AND m.role = 'admin'
   );
