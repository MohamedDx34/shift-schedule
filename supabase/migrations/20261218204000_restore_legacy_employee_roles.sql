UPDATE public.users
   SET role = CASE
     WHEN id = 'EMP-7023' THEN 'Admin'
     WHEN id IN ('EMP-7015', 'EMP-7034') THEN 'Manager'
     ELSE 'Agent'
   END,
   role_override = CASE
     WHEN id IN ('EMP-7015', 'EMP-7034') THEN 'Shift Manager'
     ELSE NULL
   END;
