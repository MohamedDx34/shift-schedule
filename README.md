# Starbase — مشروع كامل (واجهة + باك اند)

مشروع **Starbase** كامل في فولدر واحد: الواجهة ("Liquid Glass Nebula") موجودة في `public/index.html`،
والسيرفر (Node.js + Express) بيقدّمها **وكمان** الـ API بتاعها من نفس العنوان. SQLite للتطوير المحلي؛
والنشر ممكن يستخدم PostgreSQL في Supabase.
مفيش CORS ولا إعدادات إضافية، وكل حاجة بتشتغل بأمر واحد.

> ⚠️ **اقرا قسم "إيه اللي بيتحفظ على السيرفر وإيه لأ" تحت قبل ما تعتمد على النظام في الشغل الفعلي.**

## تشغيل سريع (من غير Docker)

```bash
npm install
cp .env.example .env        # عدّل اللي تحتاجه
npm run create-admin        # بيسألك على بيانات الـ Admin الأول
npm start                   # http://localhost:3000
```

للتجربة بحسابات الديمو (الباسورد `demo123`): `DEMO_MODE=true npm start`
(`EMP-2481` / `2502` / `2517` موظفين · `EMP-1001` Manager · `EMP-9000` Admin). محتاج **Node 22 أو أحدث**.

## نشر على سيرفر

### الطريقة 1: Docker (الأسهل)

```bash
cp .env.example .env         # املا ADMIN_* (أو شغّل create-admin بعدين)
docker compose up -d --build        # يشتغل على http://SERVER_IP:3000
```

البيانات بتتحفظ في volume اسمه `starbase-data` فمبتضيعش لما تحدّث الكود.
**مع HTTPS تلقائي** (محتاج دومين موجّه للسيرفر وبورتات 80/443 مفتوحة):

```bash
# في .env:   DOMAIN=app.example.com   TRUST_PROXY=1   BIND=127.0.0.1
docker compose --profile https up -d --build
```

عمل أول Admin جوه الكونتينر: `docker compose exec app node scripts/admin-cli.js create-admin`
(أو حط `ADMIN_*` في `.env` قبل أول تشغيل).

### Render + Supabase PostgreSQL

ملف `render.yaml` يجهّز خدمة Node على Render. اربط المستودع من Render Blueprint، ثم أضف القيم السرية المطلوبة
مباشرةً في Render (لا تحفظها في Git ولا ترسلها في المحادثة):

- `DATABASE_URL`: اتصال PostgreSQL لمشروع Supabase. استخدم connection string مناسبة لخادم دائم مثل Session Pooler.
- `ADMIN_ID`, `ADMIN_NAME`, `ADMIN_EMAIL`, `ADMIN_MOBILE`, `ADMIN_PASSWORD`: بيانات أول Admin؛ تُستخدم فقط إذا لم يوجد Admin.

`REQUIRE_POSTGRES=true` يمنع تشغيل Render على SQLite مؤقتة بالخطأ. عند بدء الخدمة، تطبّق migrations الموجودة
في `supabase/migrations/` تلقائيًا، وتُحفظ علامات تنفيذها في schema خاصة غير مكشوفة عبر Data API.
لا تضع `DATABASE_URL` أو أي مفتاح `service_role` في الواجهة أو ملفات المستودع. التطبيق يتصل بقاعدة البيانات من الخادم فقط.

النشر لا ينقل الحسابات أو سجلات الموظفين القديمة تلقائيًا. لنقل بيانات SQLite القديمة بأمان **قبل تشغيل الخدمة على قاعدة Supabase الجديدة**:

1. نزّل connection string من Supabase، واستخدم Session Pooler إذا كان الاتصال المباشر غير متاح من شبكتك.
2. في PowerShell من جذر المشروع، أدخل الرابط عند الطلب (لن يظهر أثناء الكتابة)، ثم شغّل الاستيراد:

```powershell
$secure = Read-Host "Supabase PostgreSQL connection string" -AsSecureString
$ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try {
  $env:DATABASE_URL = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr)
  npm run import-legacy
} finally {
  Remove-Item Env:DATABASE_URL -ErrorAction SilentlyContinue
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr)
}
```

الأمر يطبّق schema migrations، وينقل الفرق والحسابات وطلبات التسجيل والأوردرات وسجلات الإجازات والإعدادات ذات الصلة، مع الحفاظ على password hashes. لا ينقل جلسات الدخول أو محاولات الدخول المؤقتة. يرفض الدمج إذا كانت جداول الوجهة تحتوي بيانات، ويمكن إعادة تشغيله بأمان على نفس البيانات المصدر. افحص أعداد الصفوف في نتيجة الأمر قبل نشر الخدمة؛ لا تضع connection string في Git أو ترسله في المحادثة.

### الطريقة 2: Node مباشرة على السيرفر

```bash
npm ci --omit=dev
cp .env.example .env && nano .env          # NODE_ENV=production + ADMIN_*
npm start                                  # أو: pm2 start ecosystem.config.cjs
```

في فولدر `deploy/` جاهز: `starbase.service` (systemd) و`nginx.conf` و`Caddyfile`.

> مفيش محتاج compiler على السيرفر: ملف `.npmrc` بيوقّف install scripts لأن SQLite جاي جاهز (Linux/macOS/Windows، x64 وarm64).
> من غيره `npm ci` كان هيحاول يعمل compile ويفشل على أي سيرفر نضيف.

### HTTPS — مهم
الباسورد بيتبعت للسيرفر، فلازم HTTPS في الاستخدام الحقيقي. الكوكي بتتعلّم `Secure` **تلقائيًا** لما الاتصال HTTPS،
وعلى HTTP عادي (زي `http://IP:3000` للتجربة) بتشتغل عادي عشان تسجيل الدخول ميفشلش. ورا nginx/Caddy **لازم** `TRUST_PROXY=1`،
وإلا السيرفر مش هيعرف إن الاتصال HTTPS، وكل الناس هتبان IP واحد للـ rate limiter.

## إيه اللي بيتحفظ على السيرفر وإيه لأ

الفرونت بيخزّن بياناته في المتصفح (localStorage)، والباك اند بيزامن البيانات التالية بين الأجهزة:

| على السيرفر (مشترك بين كل المستخدمين) | لسه في متصفح كل مستخدم لوحده |
|---|---|
| الحسابات وطلبات التسجيل والموافقة | المتابعات (follow-ups)، الحضور، الاستراحات، الجدول، التبديلات، الـ leads، الأهداف… |
| الفرق | |
| الأوردرات وتعليقاتها | |
| قايمة الـ sources، الإجازات وطلباتها، الأذونات وأرشيفها وإعدادات التقويم | |
| الملاحظات والأخطاء والتقييمات (بحسب الفريق والصلاحيات) | |

طلبات الإجازة والأذونات وتغييرات المدير بتتزامن على السيرفر، والسجلات القديمة الموجودة بجدول `leave_records` بتظهر للمستخدمين المخولين.
الأخطاء والتقييمات بتظهر للموظف ككروت على الصفحة الرئيسية وتفتح تفاصيلها؛ هوية الحساب الذي سجلها لا تظهر للموظف.
أما باقي بيانات المتصفح المذكورة في العمود الثاني فما زالت محلية وتحتاج endpoints مستقلة لمزامنتها.

## تعديلات الواجهة (صفحة الإجازات)

في `public/index.html` اتعدّلت صفحة **Leaves** عند الـ Manager:
- لوحة **Waiting approval** بقت عمود جنب التقويم **على اليمين** (كروت رأسية، بتعمل scroll جواها، وبتفضل يمين حتى في RTL).
  على الشاشات الأضيق من 1180px بتنزل فوق التقويم. لو مفيش طلبات بتختفي والتقويم ياخد العرض كله.
- على كل يوم فيه طلبات منتظرة: **شارة عنبرية بأيقونة شخص + عدد الناس** (الـ hover بيظهر الأسماء)، بتقل لما تعمل Approve/Reject.
- **الأسماء على التقويم:** كان الاسم بيتقطع لـ `Jord…` بسبب padding جانبي؛ الاسم دلوقتي ياخد عرض اليوم كله، والـ hover على الاسم بيظهر
  **الاسم الكامل + الوردية**. (على الشاشات الضيقة جدًا الاسم الطويل لسه بيتقصّر بـ `…` والاسم الكامل في الـ hover.)
- **اتشال سطر الإرشادات** اللي كان فوق التقويم (`Choose an employee above, then click a day…`).
- **قفل تلقائي عند الحد اليومي:** لما عدد الناس في اليوم (إجازات موافق عليها + طلبات منتظرة) يوصل للحد، اليوم بيتقفل لوحده
  (قفل أحمر + خلفية مخططة + `2/2`) ومحدش من الموظفين يقدر يبعت له (عندهم بيظهر **Full** ومعطّل). لو طلب اتلغى أو الحد زاد، اليوم بيتفتح لوحده.
  القفل اليدوي لسه شغّال زي ما هو، والمدير لسه يقدر يضيف موظف بإيده على يوم مقفول.

التعديلات CSS + حوالي 40 سطر JS جوه `renderLeaveCal` و`fitLeaveCal` ومعالج الضغط على `#lvCal`، تقدر تنقلها لنسخة أحدث من الواجهة.

## الـ API

كل الردود JSON. الأخطاء: `{ "error": { "code", "message", "fields"?, "retryAfter"? } }`.
أي طلب غير `GET` لازم يبعت الهيدر `X-Requested-With: fetch` (الفرونت بيبعته).

| Method | Path | مين | وظيفته |
|---|---|---|---|
| GET | `/api/health` | الكل | `{ ok, demo }` |
| GET | `/api/auth/session` | الكل | `{ user }` (أو `null`) |
| POST | `/api/auth/signup` · `/login` · `/logout` | الكل | تسجيل / دخول / خروج |
| POST | `/api/auth/verify-password` · `/change-password` | مسجّل | تأكيد / تغيير الباسورد |
| PATCH | `/api/auth/contact` | مسجّل | موبايل/إيميل بتاعي |
| GET | `/api/teams/public` | الكل | الفرق لشاشة التسجيل |
| GET/POST/PATCH/DELETE | `/api/teams[/:id]` | كتابة: Admin | الفرق |
| GET | `/api/users` · `/api/users/directory` | Manager+ · مسجّل | الموظفين / أسماء بس |
| PATCH/DELETE | `/api/users/:id` | Manager (فريقه) / Admin | تعديل / حذف (Admin) |
| GET/POST/DELETE | `/api/accounts/requests[/:id/approve\|reject]` | Manager (فريقه) / Admin | طلبات التسجيل |
| GET/POST/PATCH/DELETE | `/api/orders[/:id]` + `/:id/comments` | حسب النطاق | الأوردرات (فلاتر: `status payment source agentId from to q completed`) |
| GET/PUT, POST `/rename` | `/api/sources` | Manager+ للكتابة | قايمة الـ sources |
| GET | `/api/workforce/state` | بحسب الدور والفريق | حالة الإجازات والأذونات والملاحظات والأخطاء والتقييمات المشتركة |
| PUT | `/api/workforce/state/:key` | بحسب الدور والفريق | تحديث مفتاح من الحالة المشتركة |
| GET | `/api/audit` | Admin | سجل النشاط |

**مين بيشوف إيه (على السيرفر نفسه):** Agent = أوردراته · Manager = أوردرات فريقه + أوردراته · Admin = كله.
رقم الأوردر فريد على كل الموظفين.

## الأمان

- باسوردات بـ **scrypt**؛ الجلسة كوكي `HttpOnly` + `SameSite=Lax`؛ في الداتابيز SHA-256 للتوكن بس.
- 5 باسوردات غلط → قفل 30 ثانية ويتضاعف (لحد 15 دقيقة)، محفوظ في الداتابيز.
- "ID مش موجود" و"باسورد غلط" نفس الرد؛ `verify-password` بيرد `200 {ok:false}` مش 401.
- حماية CSRF، هيدرز أمان وCSP، حد لحجم الطلب، rate limit على الدخول والتسجيل.

## قرارات مهمة

1. **حذف حساب بيحتفظ بأوردراته** (رسالة الفرونت بتقول بتتمسح، لكن مسح سجل المبيعات مش بيرجع). `PURGE_ORDERS_ON_USER_DELETE=true` يخليها زي الرسالة.
2. **نسيت الباسورد؟** `npm run reset-password -- --id EMP-1234` (بيسجّل خروج الموظف من كل الأجهزة).
3. **الـ Admin الكامل الوحيد هو `EMP-7023`**. الحسابان `EMP-7015` و`EMP-7034` دورهما `Shift Manager`: يقدروا يديروا الملاحظات والأخطاء ويشوفوا تقييمات الموظفين، لكن ما يقدروش يعدّلوا التقييمات أو يديروا الحسابات والإجازات. مدير الشيفت يُخزّن داخليًا كـ`Manager` مع `role_override` حفاظًا على قيود قاعدة البيانات الحالية.
4. الحسابات التجريبية المذكورة في قسم التشغيل المحلي تخص `DEMO_MODE` فقط؛ حسابات الإنتاج وأدوارها هي الموضحة هنا.
5. سجل النشاط جوه الفرونت محلي؛ السيرفر بيسجّل نسخة حقيقية في `/api/audit` والفرونت مش بيقراها لسه.

## الداتابيز والنسخ الاحتياطي

SQLite المحلي في ملف واحد (`DATABASE_PATH`). نسخة احتياطية آمنة والسيرفر شغّال:

```bash
npm run backup                              # -> data/backups/starbase-YYYYMMDD-HHMMSS.db (بيحتفظ بآخر 14)
docker compose exec app node scripts/backup.js /data/backups     # في Docker
```

جدّلها بـ cron يوميًا وانسخها بعيد عن السيرفر. التغييرات المحلية بتتطبق تلقائيًا (migrations في `src/db.js`،
**متعدّلش migration اتنشر**). أمر `npm run backup` خاص بـ SQLite فقط؛ نسخ PostgreSQL الاحتياطية تُدار من Supabase.
تغييرات PostgreSQL موجودة في `supabase/migrations/`، ويُمنع تعديل migration سبق تطبيقه.

## الاختبارات

```bash
npm test          # 80 اختبار
```

`test/client-contract.test.js` بيشغّل **client الفرونت الحقيقي** (`UPApi`) ضد سيرفر فعلي، فلو الفرونت والباك اند اختلفوا بيكشفه.

## هيكل المشروع

```
server.js · Dockerfile · docker-compose.yml · ecosystem.config.cjs
public/index.html     الواجهة
src/                  app · routes/ · db · security · middleware · validate
scripts/              admin-cli (create-admin, reset-password) · backup · import-legacy
supabase/migrations/  PostgreSQL schema migrations
deploy/               Caddyfile · nginx.conf · starbase.service
test/                 api · client-contract · extras
```
