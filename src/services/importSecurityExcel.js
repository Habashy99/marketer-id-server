
import "dotenv/config";
import XlsxPopulate from "xlsx-populate";
import { retailPoolPromise, sql } from "../config/db.js";

/* -------------------------------------------------------------------------- */
/* Configuration                                                              */
/* -------------------------------------------------------------------------- */

const EXCEL_PATH =
  process.env.SECURITY_INCIDENTS_EXCEL_PATH ||
  "D:/مندوبين_بعد_تحديد_الحالة_الأمنية.xlsx";

const EXCEL_PASSWORD =
  process.env.SECURITY_INCIDENTS_EXCEL_PASSWORD || null;

const SHEET_NAME = "Sheet1";
const FILE_TYPE = "مناديب/منسقين";

// الشخص المستثنى من تحديث الحالة الأمنية بسبب تعارض بياناته.
const EXCLUDED_STATUS_PERSON_IDS = new Set([22008]);

// لن يحدث أي تعديل إلا عند ضبط هذا المتغير صراحةً على YES.
const CONFIRM_IMPORT =
  process.env.SECURITY_IMPORT_CONFIRM === "YES";

const CHANGED_BY = process.env.SECURITY_IMPORT_CHANGED_BY
  ? Number(process.env.SECURITY_IMPORT_CHANGED_BY)
  : null;

if (
  CHANGED_BY !== null &&
  (!Number.isInteger(CHANGED_BY) || CHANGED_BY <= 0)
) {
  throw new Error(
    "SECURITY_IMPORT_CHANGED_BY يجب أن يكون رقم مستخدم صحيح.",
  );
}

const ALLOWED_STATUSES = new Set([
  "بلوك",
  "سليم",
  "تحت المراجعة",
]);

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

function cleanText(value) {
  if (value === null || value === undefined) return null;

  const result = String(value).trim();
  return result.length ? result : null;
}

function normalizeArabicDigits(value) {
  const arabicDigits = "٠١٢٣٤٥٦٧٨٩";
  const persianDigits = "۰۱۲۳۴۵۶۷۸۹";

  return String(value ?? "")
    .replace(/[٠-٩]/g, (digit) => arabicDigits.indexOf(digit))
    .replace(/[۰-۹]/g, (digit) => persianDigits.indexOf(digit));
}

function normalizeName(value) {
  if (!value) return null;

  return normalizeArabicDigits(value)
    .normalize("NFKC")
    .replace(/[\u064B-\u065F\u0670\u0640]/g, "")
    .replace(/[أإآٱ]/g, "ا")
    .replace(/ى/g, "ي")
    .replace(/ة/g, "ه")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function normalizePermitNumber(value) {
  if (value === null || value === undefined) return null;

  const result = normalizeArabicDigits(value)
    .normalize("NFKC")
    .trim()
    .replace(/\s+/g, "");

  return result || null;
}

function normalizeNationalId(value) {
  if (value === null || value === undefined) return null;

  return (
    normalizeArabicDigits(value)
      .normalize("NFKC")
      .replace(/\s+/g, "")
      .trim() || null
  );
}

function buildValidDate(year, month, day) {
  const date = new Date(Date.UTC(year, month - 1, day));

  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }

  return date;
}

function parseExcelDate(value) {
  if (value === null || value === undefined || value === "") {
    return null;
  }

  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;

    return new Date(
      Date.UTC(
        value.getFullYear(),
        value.getMonth(),
        value.getDate(),
      ),
    );
  }

  if (typeof value === "number" && Number.isFinite(value)) {
    const milliseconds = Math.round(
      (value - 25569) * 86400 * 1000,
    );

    const date = new Date(milliseconds);

    if (Number.isNaN(date.getTime())) return null;

    return new Date(
      Date.UTC(
        date.getUTCFullYear(),
        date.getUTCMonth(),
        date.getUTCDate(),
      ),
    );
  }

  const text = normalizeArabicDigits(value).trim();

  if (!text) return null;

  let match = text.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);

  if (match) {
    const [, year, month, day] = match;

    return buildValidDate(
      Number(year),
      Number(month),
      Number(day),
    );
  }

  match = text.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);

  if (match) {
    const [, day, month, year] = match;

    return buildValidDate(
      Number(year),
      Number(month),
      Number(day),
    );
  }

  const parsed = new Date(text);

  if (Number.isNaN(parsed.getTime())) return null;

  return new Date(
    Date.UTC(
      parsed.getFullYear(),
      parsed.getMonth(),
      parsed.getDate(),
    ),
  );
}

function uniqueRecordsByPermit(records) {
  const result = [];
  const seen = new Set();

  for (const record of records) {
    const permit = record.permitNumber;

    if (!permit || seen.has(permit)) continue;

    seen.add(permit);
    result.push(record);
  }

  return result;
}

/* -------------------------------------------------------------------------- */
/* Read Excel                                                                 */
/* -------------------------------------------------------------------------- */

async function readExcelRecords() {
  console.log("--------------------------------------");
  console.log("Opening Excel file...");
  console.log("Path:", EXCEL_PATH);

  const workbook = EXCEL_PASSWORD
    ? await XlsxPopulate.fromFileAsync(EXCEL_PATH, {
        password: EXCEL_PASSWORD,
      })
    : await XlsxPopulate.fromFileAsync(EXCEL_PATH);

  const sheet = workbook.sheet(SHEET_NAME);

  if (!sheet) {
    const availableSheets = workbook
      .sheets()
      .map((item) => item.name());

    throw new Error(
      `الشيت ${SHEET_NAME} غير موجود. الشيتات الموجودة: ${availableSheets.join(", ")}`,
    );
  }

  const usedRange = sheet.usedRange();

  if (!usedRange) {
    throw new Error("الشيت فارغ.");
  }

  const values = usedRange.value();

  if (!Array.isArray(values) || values.length < 2) {
    throw new Error("ملف Excel لا يحتوي على بيانات كافية.");
  }

  console.log("Excel rows detected:", values.length);

  const records = [];
  const invalidRows = [];

  for (let index = 1; index < values.length; index++) {
    const row = values[index];

    // A: رقم التصريح
    const permitNumber = normalizePermitNumber(row?.[0]);

    // B: الاسم
    const name = cleanText(row?.[1]);

    // C: تاريخ الميلاد
    const birthDate = parseExcelDate(row?.[2]);

    // D: محل الميلاد
    const birthPlace = cleanText(row?.[3]);

    // E: رقم البطاقة
    const nationalIdNumber = normalizeNationalId(row?.[4]);

    // F: الشركة
    const companyName = cleanText(row?.[5]);

    // G: تاريخ الإصدار
    const issueDate = parseExcelDate(row?.[6]);

    // H: الفرع
    const branch = cleanText(row?.[7]);

    // I: ملاحظات
    const notes = cleanText(row?.[8]);

    // J: الحالة الأمنية
    const securityStatus = cleanText(row?.[9]);

    // K: نوع الملف
    const fileType = cleanText(row?.[10]);

    if (!name) continue;

    const normalizedName = normalizeName(name);

    if (!normalizedName) {
      invalidRows.push({
        row: index + 1,
        name,
        error: "تعذر توحيد الاسم",
      });
      continue;
    }

    if (!ALLOWED_STATUSES.has(securityStatus)) {
      invalidRows.push({
        row: index + 1,
        name,
        error: `حالة أمنية غير صحيحة: ${securityStatus || "فارغة"}`,
      });
      continue;
    }

    if (fileType !== FILE_TYPE) {
      invalidRows.push({
        row: index + 1,
        name,
        error: `نوع ملف غير صحيح: ${fileType || "فارغ"}`,
      });
      continue;
    }

    records.push({
      excelRowNumber: index + 1,
      name,
      normalizedName,
      permitNumber,
      birthDate,
      birthPlace,
      nationalIdNumber,
      companyName,
      issueDate,
      branch,
      notes,
      securityStatus,
      fileType,
    });
  }

  if (invalidRows.length) {
    console.error("Invalid Excel rows:", invalidRows.length);
    console.table(invalidRows.slice(0, 50));

    throw new Error(
      `تم إيقاف العملية لوجود ${invalidRows.length} صف غير صالح. لم يتم تعديل قاعدة البيانات.`,
    );
  }

  if (!records.length) {
    throw new Error("لم يتم العثور على سجلات صالحة.");
  }

  console.log("Valid Excel records:", records.length);

  return records;
}

/* -------------------------------------------------------------------------- */
/* Group Excel records                                                        */
/* -------------------------------------------------------------------------- */

function buildExcelNameGroups(records) {
  const groups = new Map();

  for (const record of records) {
    let group = groups.get(record.normalizedName);

    if (!group) {
      group = {
        name: record.name,
        normalizedName: record.normalizedName,
        records: [],
        statuses: new Set(),
      };

      groups.set(record.normalizedName, group);
    }

    group.records.push(record);
    group.statuses.add(record.securityStatus);
  }

  const singleStatusGroups = [];
  const conflictingGroups = [];

  for (const group of groups.values()) {
    if (group.statuses.size === 1) {
      group.securityStatus = [...group.statuses][0];
      singleStatusGroups.push(group);
    } else {
      conflictingGroups.push(group);
    }
  }

  console.log("--------------------------------------");
  console.log("Unique Excel names:", groups.size);
  console.log("Names with one status:", singleStatusGroups.length);
  console.log("Names with conflicting statuses:", conflictingGroups.length);

  return {
    groups,
    singleStatusGroups,
    conflictingGroups,
  };
}

/* -------------------------------------------------------------------------- */
/* Detect duplicate permits inside Excel                                      */
/* -------------------------------------------------------------------------- */

function findExcelPermitConflicts(records) {
  const permitOwners = new Map();

  for (const record of records) {
    if (!record.permitNumber) continue;

    if (!permitOwners.has(record.permitNumber)) {
      permitOwners.set(record.permitNumber, new Set());
    }

    permitOwners
      .get(record.permitNumber)
      .add(record.normalizedName);
  }

  const conflicts = new Map();

  for (const [permitNumber, owners] of permitOwners.entries()) {
    if (owners.size > 1) {
      conflicts.set(permitNumber, [...owners]);
    }
  }

  return conflicts;
}

/* -------------------------------------------------------------------------- */
/* Load database people and permits                                           */
/* -------------------------------------------------------------------------- */

async function loadDatabasePeople(pool) {
  const result = await pool.request().query(`
    SELECT
      person.id,
      person.name,
      person.security_situation,
      person.national_id_number,
      person.file_type,
      permit.permit_number
    FROM dbo.security_persons AS person
    LEFT JOIN dbo.security_permits AS permit
      ON permit.security_person_id = person.id
    WHERE ISNULL(person.is_deleted, 0) = 0;
  `);

  const peopleById = new Map();
  const peopleByName = new Map();
  const peopleByPermit = new Map();

  for (const row of result.recordset || []) {
    const personId = Number(row.id);

    if (!peopleById.has(personId)) {
      peopleById.set(personId, {
        id: personId,
        name: row.name,
        normalizedName: normalizeName(row.name),
        securityStatus: row.security_situation,
        nationalIdNumber: row.national_id_number,
        fileType: row.file_type,
      });
    }

    const person = peopleById.get(personId);

    if (person.normalizedName) {
      if (!peopleByName.has(person.normalizedName)) {
        peopleByName.set(person.normalizedName, new Set());
      }

      peopleByName.get(person.normalizedName).add(personId);
    }

    const permitNumber = normalizePermitNumber(row.permit_number);

    if (permitNumber) {
      if (!peopleByPermit.has(permitNumber)) {
        peopleByPermit.set(permitNumber, new Set());
      }

      peopleByPermit.get(permitNumber).add(personId);
    }
  }

  return {
    peopleById,
    peopleByName,
    peopleByPermit,
    databasePeopleCount: peopleById.size,
  };
}

/* -------------------------------------------------------------------------- */
/* Build import plan                                                          */
/* -------------------------------------------------------------------------- */

function buildImportPlan(database, excelGroups, excelRecords) {
  const assignments = new Map();

  // الأشخاص الذين تمت مطابقتهم من الشيت ويجب فحص file_type لهم.
  const fileTypePersonIds = new Set();

  const blockedPersonIds = new Set();
  const excludedStatusPersonIds = new Set();

  const newPeople = [];

  const unmatchedNames = [];
  const missingPermits = [];
  const ambiguousPermits = [];
  const conflictingAssignments = [];
  const blockedNewPeople = [];

  const excelPermitConflicts =
    findExcelPermitConflicts(excelRecords);

  function assignPerson(personId, status, source, record = null) {
    // استبعاد الشخص 22008 من تحديث الحالة فقط.
    if (EXCLUDED_STATUS_PERSON_IDS.has(personId)) {
      excludedStatusPersonIds.add(personId);
      return;
    }

    if (blockedPersonIds.has(personId)) return;

    const existing = assignments.get(personId);

    if (!existing) {
      assignments.set(personId, {
        id: personId,
        securityStatus: status,
        sources: [source],
        excelRows: record ? [record.excelRowNumber] : [],
      });

      return;
    }

    if (existing.securityStatus === status) {
      if (!existing.sources.includes(source)) {
        existing.sources.push(source);
      }

      if (
        record &&
        !existing.excelRows.includes(record.excelRowNumber)
      ) {
        existing.excelRows.push(record.excelRowNumber);
      }

      return;
    }

    assignments.delete(personId);
    blockedPersonIds.add(personId);

    conflictingAssignments.push({
      personId,
      databaseName: database.peopleById.get(personId)?.name || null,
      oldStatus: existing.securityStatus,
      newStatus: status,
      source,
      reason: "الشخص مرتبط بأكثر من حالة أمنية في ملف Excel",
    });
  }

  /* ---------------------------------------------------------------------- */
  /* 1. Names with one status                                               */
  /* ---------------------------------------------------------------------- */

  for (const group of excelGroups.singleStatusGroups) {
    const databaseIds = database.peopleByName.get(
      group.normalizedName,
    );

    if (databaseIds?.size) {
      for (const personId of databaseIds) {
        fileTypePersonIds.add(personId);

        assignPerson(
          personId,
          group.securityStatus,
          "NAME",
        );
      }

      continue;
    }

    // الشخص غير موجود بالاسم: نتحقق من التصاريح قبل إضافته.
    const permitConflicts = [];
    const duplicateExcelPermits = [];

    for (const record of uniqueRecordsByPermit(group.records)) {
      const permit = record.permitNumber;

      if (!permit) continue;

      const linkedIds = database.peopleByPermit.get(permit);

      if (linkedIds?.size) {
        permitConflicts.push({
          permitNumber: permit,
          personIds: [...linkedIds],
        });
      }

      const excelOwners = excelPermitConflicts.get(permit);

      if (excelOwners?.length) {
        duplicateExcelPermits.push({
          permitNumber: permit,
          names: excelOwners,
        });
      }
    }

    if (permitConflicts.length || duplicateExcelPermits.length) {
      blockedNewPeople.push({
        name: group.name,
        reason:
          "تم منع إضافة الشخص بسبب تعارض أو تكرار رقم تصريح",
        databasePermitConflicts: permitConflicts,
        excelPermitConflicts: duplicateExcelPermits,
      });

      continue;
    }

    newPeople.push({
      name: group.name,
      normalizedName: group.normalizedName,
      securityStatus: group.securityStatus,
      records: group.records,
      permits: uniqueRecordsByPermit(group.records),
    });
  }

  /* ---------------------------------------------------------------------- */
  /* 2. Names with conflicting statuses: match by permit and name          */
  /* ---------------------------------------------------------------------- */

  for (const group of excelGroups.conflictingGroups) {
    const databaseIdsByName = database.peopleByName.get(
      group.normalizedName,
    );

    if (!databaseIdsByName?.size) {
      unmatchedNames.push({
        name: group.name,
        reason:
          "الاسم غير موجود وله أكثر من حالة؛ لا يمكن إنشاء شخص جديد بأمان",
      });

      continue;
    }

    for (const record of group.records) {
      const permitNumber = record.permitNumber;

      if (!permitNumber) {
        missingPermits.push({
          name: record.name,
          excelRow: record.excelRowNumber,
          status: record.securityStatus,
          reason: "رقم التصريح غير موجود في Excel",
        });

        continue;
      }

      const databaseIds = database.peopleByPermit.get(permitNumber);

      if (!databaseIds?.size) {
        missingPermits.push({
          name: record.name,
          permitNumber,
          excelRow: record.excelRowNumber,
          status: record.securityStatus,
          reason: "رقم التصريح غير موجود في قاعدة البيانات",
        });

        continue;
      }

      if (databaseIds.size !== 1) {
        ambiguousPermits.push({
          name: record.name,
          permitNumber,
          excelRow: record.excelRowNumber,
          databasePersonIds: [...databaseIds],
          reason: "رقم التصريح مرتبط بأكثر من شخص",
        });

        continue;
      }

      const personId = [...databaseIds][0];
      const person = database.peopleById.get(personId);

      if (
        !person ||
        person.normalizedName !== group.normalizedName
      ) {
        ambiguousPermits.push({
          name: record.name,
          permitNumber,
          excelRow: record.excelRowNumber,
          databasePersonId: personId,
          databaseName: person?.name || null,
          reason: "رقم التصريح مرتبط باسم مختلف",
        });

        continue;
      }

      // الشخص موجود في الشيت؛ يدخل في فحص file_type.
      fileTypePersonIds.add(personId);

      // تحديث الحالة يتم وفق التصريح والاسم، مع احترام الاستثناءات.
      assignPerson(
        personId,
        record.securityStatus,
        `PERMIT:${permitNumber}`,
        record,
      );
    }
  }

  const matchedPeople = [...assignments.values()];

  // كل شخص مطابق للشيت تتم معالجته حتى لو استُبعد من تحديث الحالة.
  const existingPeopleToProcess = [...fileTypePersonIds].map(
    (personId) => {
      const assignment = assignments.get(personId);

      return {
        id: personId,
        securityStatus: assignment?.securityStatus ?? null,
        updateSecurityStatus: Boolean(assignment),
      };
    },
  );

  const nameMatchedPeopleCount = matchedPeople.filter(
    (person) => person.sources.includes("NAME"),
  ).length;

  const permitMatchedPeopleCount = matchedPeople.filter(
    (person) =>
      person.sources.some((source) => source.startsWith("PERMIT:")),
  ).length;

  return {
    matchedPeople,
    existingPeopleToProcess,
    newPeople,

    blockedPersonIds: [...blockedPersonIds],
    excludedStatusPersonIds: [...excludedStatusPersonIds],

    unmatchedNames,
    missingPermits,
    ambiguousPermits,
    conflictingAssignments,
    blockedNewPeople,

    nameMatchedPeopleCount,
    permitMatchedPeopleCount,
  };
}

/* -------------------------------------------------------------------------- */
/* Print import plan                                                          */
/* -------------------------------------------------------------------------- */

function printImportPlan(plan, database) {
  const totalNewPermits = plan.newPeople.reduce(
    (total, person) => total + person.permits.length,
    0,
  );

  console.log("--------------------------------------");
  console.log("IMPORT PLAN");
  console.log("--------------------------------------");

  console.log(
    "Active database people:",
    database.databasePeopleCount,
  );

  console.log(
    "Existing people found in Excel:",
    plan.existingPeopleToProcess.length,
  );

  console.log(
    "Existing people with status updates planned:",
    plan.matchedPeople.length,
  );

  console.log(
    "Person 22008 / excluded status updates:",
    plan.excludedStatusPersonIds.length,
  );

  console.log(
    "New people to insert:",
    plan.newPeople.length,
  );

  console.log(
    "New permits to insert:",
    totalNewPermits,
  );

  console.log(
    "People blocked due to status conflicts:",
    plan.blockedPersonIds.length,
  );

  console.log("Unmatched names:", plan.unmatchedNames.length);
  console.log("Missing or unmatched permits:", plan.missingPermits.length);
  console.log("Ambiguous permits:", plan.ambiguousPermits.length);
  console.log(
    "Conflicting assignments:",
    plan.conflictingAssignments.length,
  );
  console.log(
    "New people blocked due to permit conflicts:",
    plan.blockedNewPeople.length,
  );

  if (plan.unmatchedNames.length) {
    console.log("Unmatched names:");
    console.table(plan.unmatchedNames.slice(0, 50));
  }

  if (plan.missingPermits.length) {
    console.log("Missing permits:");
    console.table(plan.missingPermits.slice(0, 50));
  }

  if (plan.ambiguousPermits.length) {
    console.log("Ambiguous permits:");
    console.table(plan.ambiguousPermits.slice(0, 50));
  }

  if (plan.conflictingAssignments.length) {
    console.log("Conflicting assignments:");
    console.table(plan.conflictingAssignments.slice(0, 50));
  }

  if (plan.blockedNewPeople.length) {
    console.log("Blocked new people:");
    console.dir(plan.blockedNewPeople.slice(0, 50), {
      depth: 5,
    });
  }

  console.log("--------------------------------------");
}

/* -------------------------------------------------------------------------- */
/* Transaction helpers                                                        */
/* -------------------------------------------------------------------------- */

function createRequest(transaction) {
  return new sql.Request(transaction);
}

/* -------------------------------------------------------------------------- */
/* Update existing person                                                     */
/* -------------------------------------------------------------------------- */

async function updateExistingPerson(transaction, person) {
  const request = createRequest(transaction);

  request.input("personId", sql.Int, person.id);

  request.input(
    "updateSecurityStatus",
    sql.Bit,
    person.updateSecurityStatus,
  );

  request.input(
    "securityStatus",
    sql.NVarChar(100),
    person.securityStatus,
  );

  request.input(
    "fileType",
    sql.NVarChar(200),
    FILE_TYPE,
  );

  request.input(
    "changedBy",
    sql.Int,
    CHANGED_BY,
  );

  const result = await request.query(`
    SET NOCOUNT ON;

    DECLARE @OldStatus NVARCHAR(100);
    DECLARE @OldFileType NVARCHAR(200);

    SELECT
      @OldStatus = security_situation,
      @OldFileType = file_type
    FROM dbo.security_persons WITH (UPDLOCK, HOLDLOCK)
    WHERE id = @personId
      AND ISNULL(is_deleted, 0) = 0;

    IF @@ROWCOUNT = 0
    BEGIN
      THROW 50001, N'الشخص غير موجود أو غير نشط أثناء التحديث.', 1;
    END;

    DECLARE @StatusChanged BIT = 0;
    DECLARE @FileTypeChanged BIT = 0;

    IF
      @updateSecurityStatus = 1
      AND ISNULL(@OldStatus, N'') <> ISNULL(@securityStatus, N'')
    BEGIN
      SET @StatusChanged = 1;
    END;

    IF ISNULL(@OldFileType, N'') <> @fileType
    BEGIN
      SET @FileTypeChanged = 1;
    END;

    -- لا يتم تحديث الحالة إلا للأشخاص المسموح بتحديث حالتهم.
    -- لا يتم تحديث file_type إلا للشخص المطابق الموجود في Excel.
    IF @StatusChanged = 1 OR @FileTypeChanged = 1
    BEGIN
      UPDATE dbo.security_persons
      SET
        security_situation =
          CASE
            WHEN @StatusChanged = 1 THEN @securityStatus
            ELSE security_situation
          END,
        file_type =
          CASE
            WHEN @FileTypeChanged = 1 THEN @fileType
            ELSE file_type
          END,
        updated_at = SYSDATETIME()
      WHERE id = @personId;
    END;

    -- سجل تاريخ الحالة فقط عند حدوث تغيير فعلي في الحالة.
    IF @StatusChanged = 1
    BEGIN
      INSERT INTO dbo.security_status_history
      (
        security_person_id,
        old_status,
        new_status,
        reason,
        changed_by,
        changed_at
      )
      VALUES
      (
        @personId,
        @OldStatus,
        @securityStatus,
        N'تحديث الحالة الأمنية من ملف مناديب/منسقين',
        @changedBy,
        SYSDATETIME()
      );
    END;

    SELECT
      @StatusChanged AS StatusChanged,
      @FileTypeChanged AS FileTypeChanged;
  `);

  return {
    statusChanged: Number(
      result.recordset?.[0]?.StatusChanged || 0,
    ),
    fileTypeChanged: Number(
      result.recordset?.[0]?.FileTypeChanged || 0,
    ),
  };
}

/* -------------------------------------------------------------------------- */
/* Insert new person                                                          */
/* -------------------------------------------------------------------------- */

async function insertNewPerson(transaction, person) {
  const firstRecord = person.records[0];
  const request = createRequest(transaction);

  request.input("name", sql.NVarChar(255), firstRecord.name);

  request.input(
    "nationalIdNumber",
    sql.NVarChar(100),
    firstRecord.nationalIdNumber,
  );

  request.input(
    "birthDate",
    sql.Date,
    firstRecord.birthDate,
  );

  request.input(
    "birthPlace",
    sql.NVarChar(150),
    firstRecord.birthPlace,
  );

  request.input(
    "securityStatus",
    sql.NVarChar(100),
    person.securityStatus,
  );

  request.input(
    "notes",
    sql.NVarChar(sql.MAX),
    firstRecord.notes,
  );

  request.input(
    "companyName",
    sql.NVarChar(255),
    firstRecord.companyName,
  );

  request.input(
    "branch",
    sql.NVarChar(255),
    firstRecord.branch,
  );

  request.input(
    "fileType",
    sql.NVarChar(200),
    FILE_TYPE,
  );

  const result = await request.query(`
    SET NOCOUNT ON;

    INSERT INTO dbo.security_persons
    (
      name,
      national_id_number,
      birth_date,
      birth_place,
      security_situation,
      notes,
      created_at,
      updated_at,
      company_display_name,
      branch,
      branch_name,
      file_type,
      advertising_company_name,
      is_deleted
    )
    OUTPUT INSERTED.id AS PersonId
    VALUES
    (
      @name,
      @nationalIdNumber,
      @birthDate,
      @birthPlace,
      @securityStatus,
      @notes,
      SYSDATETIME(),
      NULL,
      @companyName,
      @branch,
      @branch,
      @fileType,
      @companyName,
      0
    );
  `);

  const personId = Number(result.recordset?.[0]?.PersonId);

  if (!personId) {
    throw new Error(
      `تعذر الحصول على رقم الشخص الجديد: ${person.name}`,
    );
  }

  return personId;
}

/* -------------------------------------------------------------------------- */
/* Insert new permits                                                         */
/* -------------------------------------------------------------------------- */

async function insertNewPermits(
  transaction,
  personId,
  permits,
) {
  let insertedCount = 0;

  for (const record of permits) {
    if (!record.permitNumber) continue;

    const request = createRequest(transaction);

    request.input("personId", sql.Int, personId);

    request.input(
      "permitNumber",
      sql.NVarChar(100),
      record.permitNumber,
    );

    request.input(
      "companyName",
      sql.NVarChar(255),
      record.companyName,
    );

    request.input(
      "issueDate",
      sql.Date,
      record.issueDate,
    );

    request.input(
      "branch",
      sql.NVarChar(255),
      record.branch,
    );

    request.input(
      "notes",
      sql.NVarChar(sql.MAX),
      record.notes,
    );

    const result = await request.query(`
      SET NOCOUNT ON;

      IF EXISTS
      (
        SELECT 1
        FROM dbo.security_permits WITH (UPDLOCK, HOLDLOCK)
        WHERE permit_number = @permitNumber
      )
      BEGIN
        THROW 50002, N'رقم التصريح موجود بالفعل ولا يمكن إضافته مرة أخرى.', 1;
      END;

      INSERT INTO dbo.security_permits
      (
        security_person_id,
        permit_number,
        company_name,
        issue_date,
        branch,
        notes
      )
      VALUES
      (
        @personId,
        @permitNumber,
        @companyName,
        @issueDate,
        @branch,
        @notes
      );

      SELECT 1 AS Inserted;
    `);

    insertedCount += Number(
      result.recordset?.[0]?.Inserted || 0,
    );
  }

  return insertedCount;
}

/* -------------------------------------------------------------------------- */
/* Apply import in one transaction                                            */
/* -------------------------------------------------------------------------- */

async function applyImport(pool, plan) {
  const transaction = new sql.Transaction(pool);

  let processedExistingPeople = 0;
  let changedSecurityStatuses = 0;
  let changedFileTypes = 0;
  let insertedPeople = 0;
  let insertedPermits = 0;

  try {
    await transaction.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);

    /*
     * تحديث الأشخاص الموجودين في Excel فقط.
     *
     * security_situation:
     * يتغير فقط إذا كانت هناك مطابقة آمنة للحالة.
     *
     * file_type:
     * يتغير فقط للشخص الموجود في Excel،
     * وإذا لم تكن قيمته الحالية "مناديب/منسقين".
     */

    for (const person of plan.existingPeopleToProcess) {
      const result = await updateExistingPerson(
        transaction,
        person,
      );

      processedExistingPeople++;
      changedSecurityStatuses += result.statusChanged;
      changedFileTypes += result.fileTypeChanged;
    }

    /*
     * إضافة الأشخاص غير الموجودين في قاعدة البيانات.
     * هؤلاء الأشخاص مصدرهم Excel فقط.
     */

    for (const person of plan.newPeople) {
      const personId = await insertNewPerson(
        transaction,
        person,
      );

      insertedPeople++;

      insertedPermits += await insertNewPermits(
        transaction,
        personId,
        person.permits,
      );
    }

    await transaction.commit();

    return {
      processedExistingPeople,
      changedSecurityStatuses,
      changedFileTypes,
      insertedPeople,
      insertedPermits,
    };
  } catch (error) {
    try {
      await transaction.rollback();
    } catch {
      // قد تكون المعاملة قد أُلغيت بالفعل.
    }

    throw error;
  }
}

/* -------------------------------------------------------------------------- */
/* Main                                                                       */
/* -------------------------------------------------------------------------- */

async function importSecurityExcel() {
  console.log("======================================");
  console.log("SECURITY PERSONS CLASSIFICATION");
  console.log("======================================");

  console.log("Excel:", EXCEL_PATH);
  console.log("Sheet:", SHEET_NAME);
  console.log("Target file_type:", FILE_TYPE);

  // 1. قراءة Excel.
  const excelRecords = await readExcelRecords();

  console.log("Excel records:", excelRecords.length);

  // 2. تجميع سجلات Excel حسب الاسم.
  const excelGroups = buildExcelNameGroups(excelRecords);

  // 3. الاتصال بقاعدة retail.
  const pool = await retailPoolPromise;

  // 4. قراءة الأشخاص وتصاريحهم من قاعدة البيانات.
  const database = await loadDatabasePeople(pool);

  // 5. بناء خطة التحديث والإضافة.
  const plan = buildImportPlan(
    database,
    excelGroups,
    excelRecords,
  );

  // 6. عرض الخطة قبل التنفيذ.
  printImportPlan(plan, database);

  // 7. ملخص الحالات الموجودة في Excel.
  const statusCounts = {
    بلوك: 0,
    سليم: 0,
    "تحت المراجعة": 0,
  };

  for (const record of excelRecords) {
    statusCounts[record.securityStatus]++;
  }

  console.log("Excel classification:");
  console.table(statusCounts);

  // 8. منع التنفيذ دون موافقة صريحة.
  if (!CONFIRM_IMPORT) {
    console.log("--------------------------------------");
    console.log("DRY RUN - لم يتم تعديل قاعدة البيانات.");
    console.log("--------------------------------------");

    console.log(
      "الأشخاص الموجودون في Excel والمطابقون لقاعدة البيانات:",
      plan.existingPeopleToProcess.length,
    );

    console.log(
      "تغييرات الحالة الأمنية المخططة:",
      plan.matchedPeople.length,
    );

    console.log(
      "الأشخاص الجدد المطلوب إضافتهم:",
      plan.newPeople.length,
    );

    console.log(
      "التصاريح الجديدة المطلوب إضافتها:",
      plan.newPeople.reduce(
        (total, person) => total + person.permits.length,
        0,
      ),
    );

    console.log("--------------------------------------");
    console.log("لم يتم تنفيذ أي INSERT أو UPDATE.");
    console.log("--------------------------------------");

    return;
  }

  if (
    !plan.existingPeopleToProcess.length &&
    !plan.newPeople.length
  ) {
    console.log("لا توجد سجلات آمنة للتحديث أو الإضافة.");
    return;
  }

  // 9. تنفيذ جميع التغييرات داخل Transaction واحدة.
  console.log("--------------------------------------");
  console.log("بدء تنفيذ الاستيراد...");
  console.log("--------------------------------------");

  const summary = await applyImport(pool, plan);

  console.log("======================================");
  console.log("IMPORT FINISHED SUCCESSFULLY");
  console.log("======================================");

  console.log(
    "Existing people processed:",
    summary.processedExistingPeople,
  );

  console.log(
    "Actual security status changes:",
    summary.changedSecurityStatuses,
  );

  console.log(
    "Actual file_type changes:",
    summary.changedFileTypes,
  );

  console.log(
    "New people inserted:",
    summary.insertedPeople,
  );

  console.log(
    "New permits inserted:",
    summary.insertedPermits,
  );

  console.log("--------------------------------------");
  console.log("تم التعامل فقط مع الأشخاص الموجودين في Excel.");
  console.log(
    "تم ضبط file_type إلى مناديب/منسقين عند الحاجة فقط.",
  );
  console.log("لم يتم تعديل الأشخاص غير الموجودين في Excel.");
  console.log("لم يتم تعديل التصاريح الموجودة مسبقًا.");
  console.log("لم يتم تعديل security_incidents.");
  console.log("لم يتم تحديث الحالة الأمنية للشخص 22008.");
  console.log("تم تسجيل تغييرات الحالة الفعلية في security_status_history.");
  console.log("======================================");
}

/* -------------------------------------------------------------------------- */
/* Run                                                                        */
/* -------------------------------------------------------------------------- */

importSecurityExcel()
  .then(() => {
    console.log("Security Excel classification finished.");
    process.exitCode = 0;
  })
  .catch((error) => {
    console.error("CLASSIFICATION FAILED:", error);
    process.exitCode = 1;
  });
