# Starbase — Backend

باك اند مشروع **Starbase** (واجهة "Liquid Glass Nebula"). Node.js + Express + SQLite.
السيرفر بيقدّم الصفحة نفسها **وكمان** الـ API بتاعها من نفس العنوان، فمفيش CORS ولا إعدادات إضافية.

## تشغيل سريع

```bash
npm install
cp .env.example .env        # عدّل اللي تحتاجه
npm run create-admin        # بيسألك على بيانات الـ Admin الأول (الباسورد مش بيظهر وانت بتكتبه)
npm start                   # http://localhost:3000
```

عايز تجرّب بسرعة؟ شغّل بحسابات الديمو (باسورد كلها `demo123`):

```bash
DEMO_MODE=true npm start
```

| الحساب | الدور |
|---|---|
| `EMP-2481` / `EMP-2502` / `EMP-2517` | Agent |
| `EMP-1001` | Manager |
| `EMP-9000` | Admin |

> المتطلبات: Node 22 أو أحدث.

## إزاي الفرونت بيتصل بالباك اند

الـ HTML فيه client جاهز (`window.UPApi`) بيشتغل في وضع الـ API **بس لو** الصفحة فيها
`<meta name="starbase-api" content="1">`. السيرفر بيضيف التاج ده وهو بيقدّم الصفحة،
فالملف `public/index.html` فاضل زي ما هو بالظبط (وبيفضل شغّال لو فتحته مباشرة من الجهاز في الوضع المحلي القديم).

## الـ API

كل الردود JSON. الأخطاء بالشكل `{ "error": { "code", "message", "fields"?, "retryAfter"? } }`
و`fields` بيربط كل رسالة بالحقل اللي غلط (الفرونت بيعرضها تحت الحقل).
أي طلب غير `GET` لازم يبعت الهيدر `X-Requested-With: fetch` (حماية CSRF — الفرونت بيبعته).

| Method | Path | مين | وظيفته |
|---|---|---|---|
| GET | `/api/health` | الكل | `{ ok, demo }` |
| GET | `/api/auth/session` | الكل | `{ user }` (أو `null`) |
| POST | `/api/auth/signup` | الكل | طلب حساب جديد (بيستنى موافقة) |
| POST | `/api/auth/login` | الكل | تسجيل دخول (كوكي HttpOnly) |
| POST | `/api/auth/logout` | الكل | تسجيل خروج |
| POST | `/api/auth/verify-password` | مسجّل | تأكيد الباسورد → `{ ok }` |
| POST | `/api/auth/change-password` | مسجّل | بيطلّع باقي الأجهزة |
| PATCH | `/api/auth/contact` | مسجّل | موبايل/إيميل بتاعي (بالباسورد) |
| GET | `/api/teams/public` | الكل | قايمة الفرق لشاشة التسجيل |
| GET / POST / PATCH / DELETE | `/api/teams[/:id]` | قراءة: مسجّل · كتابة: Admin | الفرق |
| GET | `/api/users` | Manager/Admin | الموظفين في نطاقي |
| GET | `/api/users/directory` | مسجّل | أسماء بس (فريقي + الـ Admin) |
| PATCH / DELETE | `/api/users/:id` | Manager (فريقه) / Admin | تعديل / حذف (الحذف Admin بس) |
| GET | `/api/accounts/requests?status=` | Manager/Admin | طلبات التسجيل |
| POST | `/api/accounts/requests/:id/approve` \| `/reject` | Manager (فريقه) / Admin | موافقة / رفض |
| DELETE | `/api/accounts/requests/:id` | Manager/Admin | مسح طلب مرفوض |
| GET | `/api/orders?withComments=1&limit=&offset=` | مسجّل | `{ items, total, limit, offset }` + فلاتر `status payment source agentId from to q completed` |
| GET / POST / PATCH / DELETE | `/api/orders[/:id]` | حسب النطاق | الأوردرات |
| POST | `/api/orders/:id/comments` | اللي يشوف الأوردر | تعليق |
| GET / PUT | `/api/sources` | قراءة: مسجّل · كتابة: Manager/Admin | قايمة الـ sources |
| POST | `/api/sources/rename` | Manager/Admin | إعادة تسمية source في كل الأوردرات |
| GET | `/api/audit?q=&limit=&offset=` | Admin | سجل النشاط |

### مين بيشوف إيه
- **Agent** → أوردراته بس.
- **Manager** → أوردرات فريقه (اللي من غير فريق بيكوّنوا مجموعة لوحدهم) + أوردراته.
- **Admin** → كل حاجة.
- رقم الأوردر **فريد على كل الموظفين**. لو متكرر بيتقال اسم صاحبه بس لو إنت مسموحلك تشوفه.

الصلاحيات بتتطبّق على السيرفر نفسه، مش على الفرونت بس.

## الأمان

- الباسوردات بـ **scrypt** + salt عشوائي، والمقارنة بـ `timingSafeEqual`. الباسورد الحقيقي بيتبعت للسيرفر، فـ **لازم HTTPS في الإنتاج**.
- الجلسة كوكي `HttpOnly` + `SameSite=Lax` (+ `Secure` في الإنتاج). في الداتابيز بنخزّن **SHA-256** للتوكن بس.
- 5 باسوردات غلط → قفل 30 ثانية، وكل قفل بعده بيتضاعف (لحد 15 دقيقة). القفل في الداتابيز فمبيتصفّرش بإعادة تشغيل السيرفر.
- "ID مش موجود" و"باسورد غلط" بنفس الرد ونفس الوقت تقريبًا، ورسالة "بانتظار الموافقة" مبتتقالش غير بعد ما الباسورد يبقى صح.
- `verify-password` بيرد `200 {ok:false}` على الباسورد الغلط، **مش 401** (الفرونت بيفسّر 401 كأنك اتفصلت).
- حماية CSRF (هيدر مخصوص + فحص `Origin`)، وهيدرز أمان وCSP، وحد أقصى لحجم الطلب، وrate limit على الدخول والتسجيل.

## قرارات مهمة (اقرأها)

1. **حذف حساب موظف بيحتفظ بأوردراته** افتراضيًا. رسالة التأكيد في الفرونت بتقول إنها بتتمسح، لكن مسح سجل المبيعات مش حاجة ترجع منها. لو عايز نفس كلام الرسالة بالظبط: `PURGE_ORDERS_ON_USER_DELETE=true`.
2. **نسيت الباسورد؟** الفرونت مفيهوش شاشة لده، فاستخدم: `npm run reset-password -- --id EMP-1234` (بيسجّل خروج الموظف من كل الأجهزة).
3. **الـ rate limiter بيعتمد على IP**. ورا nginx أو أي proxy لازم تضبط `TRUST_PROXY=1`، وإلا كل الناس هتبان IP واحد.
4. **الـ Admin واحد**: الـ API مش بيسمح بإعطاء دور Admin لحد، ولا بتغيير دور الـ Admin.
5. الصفحات اللي الفرونت نفسه كاتب إنها "removed from this build" (الاستراحات، الحضور، إلخ) **مش جزء من الباك اند ده**.
6. سجل النشاط في الفرونت محلي في المتصفح. السيرفر بيسجّل نسخة حقيقية (`/api/audit`) لكن الفرونت مش بيقراها لسه.

## الداتابيز والنسخ الاحتياطي

SQLite في ملف واحد (`DATABASE_PATH`) بوضع WAL. للنسخ الاحتياطي وهو شغّال:

```bash
sqlite3 data/starbase.db ".backup 'backup.db'"
```

التغييرات في الجداول بتتطبق تلقائيًا عند التشغيل (migrations في `src/db.js`؛ **متعدّلش migration اتنشر**، ضيف واحدة جديدة).
SQLite مناسب لسيرفر واحد. لو هتشغّل أكتر من نسخة، هتحتاج داتابيز مركزية.

## نشر على سيرفر

```bash
NODE_ENV=production TRUST_PROXY=1 ADMIN_ID=EMP-0001 ADMIN_NAME="..." ADMIN_EMAIL=... ADMIN_MOBILE=01... ADMIN_PASSWORD=... npm start
```

شغّله ورا nginx/Caddy بـ HTTPS، واستخدم `systemd` أو `pm2` عشان يرجع يقوم لو وقع. السيرفر بيقفل بهدوء مع `SIGTERM`.

## الاختبارات

```bash
npm test
```

- `test/api.test.js` — كل الـ endpoints والصلاحيات وقواعد التحقق.
- `test/client-contract.test.js` — بيشغّل **client الفرونت الحقيقي** (`UPApi` من `public/index.html`) ضد سيرفر فعلي، فلو الفرونت والباك اند اختلفوا الاختبار ده هو اللي هيكشفه.
- `test/extras.test.js` — وضع الديمو، حارس الإنتاج، الـ rate limit.

## هيكل المشروع

```
server.js            نقطة التشغيل
src/app.js           تجميع السيرفر (الـ API + الصفحة)
src/routes/          auth · users · accounts · teams · orders · sources · audit
src/db.js            الجداول والـ migrations
src/security.js      الباسوردات والتوكنات والقفل
src/middleware.js    الهيدرز · CSRF · الجلسات · الصلاحيات
src/validate.js      قواعد التحقق ورسائلها (نفس قواعد الفرونت)
scripts/admin-cli.js create-admin · reset-password
public/index.html    الواجهة
```
