ALTER TABLE public.users
  ADD COLUMN role_override text
  CONSTRAINT users_role_override_check
  CHECK (role_override IS NULL OR role_override = 'Shift Manager');

UPDATE public.users
   SET role = 'Manager', role_override = NULL
 WHERE role = 'Admin' AND id <> 'EMP-7023';

UPDATE public.users
   SET role = 'Admin', role_override = NULL
 WHERE id = 'EMP-7023';

UPDATE public.users
   SET role = 'Manager', role_override = 'Shift Manager'
 WHERE id IN ('EMP-7015', 'EMP-7034');
