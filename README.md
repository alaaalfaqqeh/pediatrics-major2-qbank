# بنك أسئلة الأطفال — Major 2 (Pediatrics QBank)

تطبيق ويب (PWA) مجمّع ومنقّح لأسئلة الـ MCQ من ملف اختبارات الأطفال (209 صفحات، الدفعات 1–6 + البكالوريوس + الأسئلة التجريبية)، يدعم **العمل بدون إنترنت (Offline)** و**حفظ التقدم تلقائياً** عبر `IndexedDB`.

## إحصائيات البيانات المستخرجة
- **إجمالي الأسئلة المستخرجة**: 1,033 سؤال MCQ (بدون أي سؤال ناقص الإجابة).
- **عدد الأسئلة الفريدة بعد إزالة التكرار**: 714 سؤالاً.
- **الأسئلة المتكررة (2+ امتحانات رسمية)**: 74 سؤالاً (منها 18 سؤالاً تكررت 3+ مرات).
- **الأسئلة ذات خلاف في مفتاح الإجابة بين الدفعات**: 7 أسئلة (مميّزة بتنبيه واضح).
- **التصنيف**: 9 شباتر رئيسية و50+ مرض/موضوع فرعي.

## الملفات
- `index.html` / `styles.css` / `app.js` / `data.js`: نسخة الويب التقدمية (PWA) جاهزة للنشر.
- `sw.js` / `manifest.webmanifest` / `icons/icon.svg`: دعم التثبيت على الجوال والعمل بدون نت بعد أول فتح.
- `pediatrics-qbank-offline.html`: **ملف HTML واحد مستقل تماماً** يمكنك إرساله عبر تيليجرام/واتساب ليعمل مباشرة على أي جهاز بدون إنترنت.
- `firebase-config.js`: قالب جاهز لتفعيل المزامنة السحابية عبر Firebase Auth + Firestore.

## النشر على GitHub Pages (رابط مباشر مجاني)
```bash
cd peds-qbank
git init
git add .
git commit -m "Initial Pediatrics Major 2 MCQ QBank"
git branch -M main
git remote add origin https://github.com/<USERNAME>/<REPO>.git
git push -u origin main
```
ثم من إعدادات المستودع على GitHub: **Settings → Pages → Source: `main` / `(root)`**.

## تفعيل المزامنة السحابية (اختياري)
افتح `firebase-config.js` وأضف إعدادات مشروع Firebase وغيّر `enabled: true` لربط التقدم بحساب الطالب بين الجوال والكمبيوتر.
