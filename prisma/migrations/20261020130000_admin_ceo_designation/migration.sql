-- Admins may now be the CEO, who has every power a Super-Admin has.
ALTER TABLE "Admin" DROP CONSTRAINT "Admin_designation_check";
ALTER TABLE "Admin" ADD CONSTRAINT "Admin_designation_check"
  CHECK ("designation" IN ('CEO', 'Super-Admin', 'Manager', 'Developer'));
