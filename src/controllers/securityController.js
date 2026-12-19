import { sql, retailPoolPromise } from "../config/db.js";

/* -------------------------------------------------------------------------- */
/* Constants                                                                  */
/* -------------------------------------------------------------------------- */

const VALID_STATUSES = ["سليم", "تحت المراجعة", "مرفوض", "غير محدد", "بلوك"];

const VALID_JOBS = ["عميل", "مندوب", "مندوبة", "منسق", "منسقة"];

const DEFAULT_PAGE_SIZE = 30;
const MAX_PAGE_SIZE = 30;

/* -------------------------------------------------------------------------- */
/* General Helpers                                                            */
/* -------------------------------------------------------------------------- */

function clean(value) {
  if (value === undefined || value === null) return null;

  const result = String(value).trim();
  return result || null;
}

function normalizeArabic(value) {
  return String(value ?? "")
    .replace(/[\s\u0640]+/g, "")
    .replace(/[أإآ]/g, "ا")
    .replace(/ى/g, "ي")
    .trim();
}

function validNationalId(value) {
  return /^\d{14}$/.test(clean(value) || "");
}

function parseDate(value) {
  const dateValue = clean(value);

  if (!dateValue) return null;

  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateValue);

  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);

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

function appendNote(oldNotes, newNote) {
  const oldValue = clean(oldNotes);
  const newValue = clean(newNote);

  if (!newValue) return oldValue;
  if (!oldValue) return newValue;

  return `${oldValue}\n${newValue}`;
}

function getSecurityStatusFromNotes(notes, fallback = "غير محدد") {
  const value = normalizeArabic(notes);

  if (value.includes("ممنوع")) return "بلوك";

  if (value.includes("تمأخذجزاءبسبب")) {
    return "تحت المراجعة";
  }

  if (value.includes("لامانع")) return "سليم";

  return clean(fallback) || "غير محدد";
}

function getSecurityStatus(body) {
  return getSecurityStatusFromNotes(body?.notes, body?.security_status);
}

function getSourceLabel(sourceType) {
  return sourceType === "temporary" ? "مؤقت" : "أساسي";
}

function sendServerError(res, error, action) {
  console.error(`${action} error:`, error);

  return res.status(500).json({
    success: false,
    message: `تعذر ${action}.`,
    error: process.env.NODE_ENV === "development" ? error.message : undefined,
  });
}

async function rollbackSafely(transaction) {
  if (!transaction) return;

  try {
    await transaction.rollback();
  } catch {
    // Transaction may already be rolled back or committed.
  }
}

/* -------------------------------------------------------------------------- */
/* Coordinator Normalization                                                  */
/* -------------------------------------------------------------------------- */

function normalizeCoordinator(row) {
  return {
    id: row.id ?? null,
    code: clean(row.code),
    name: clean(row.name),
    job: clean(row.job),
    company_name: clean(row.company_name),
    national_id_number: clean(row.national_id_number),
    mobile: clean(row.mobile),

    area: clean(row.area),
    governorate: clean(row.governorate),

    notes: clean(row.notes),
    security_situation: clean(row.security_situation) || "غير محدد",

    advertising_company_id:
      row.advertising_company_id == null
        ? null
        : Number(row.advertising_company_id),

    branch: clean(row.branch),
  };
}

/* -------------------------------------------------------------------------- */
/* Validation                                                                 */
/* -------------------------------------------------------------------------- */

function validateBody(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return "بيانات الطلب غير صحيحة.";
  }

  const name = clean(body.name);
  const nationalId = clean(body.national_id_number);
  const job = clean(body.job);
  const status = getSecurityStatus(body);

  const amount = clean(body.value_of_stolen_goods);
  const birthDate = clean(body.birth_date);
  const incidentDate = clean(body.incident_date);
  const permitDate = clean(body.permit_issue_date);

  if (!name) return "يرجى إدخال الاسم.";

  if (!validNationalId(nationalId)) {
    return "الرقم القومي يجب أن يتكون من 14 رقمًا.";
  }

  if (!VALID_JOBS.includes(job)) {
    return "الوظيفة غير صحيحة.";
  }

  if (!VALID_STATUSES.includes(status)) {
    return "الموقف الأمني غير صحيح.";
  }

  if (birthDate && !parseDate(birthDate)) {
    return "تاريخ الميلاد غير صحيح. استخدم YYYY-MM-DD.";
  }

  if (
    amount !== null &&
    (!Number.isFinite(Number(amount)) || Number(amount) < 0)
  ) {
    return "قيمة البضاعة غير صحيحة.";
  }

  if (incidentDate && !parseDate(incidentDate)) {
    return "تاريخ الواقعة غير صحيح. استخدم YYYY-MM-DD.";
  }

  if (permitDate && !parseDate(permitDate)) {
    return "تاريخ إصدار التصريح غير صحيح. استخدم YYYY-MM-DD.";
  }

  if (
    body.advertising_company !== undefined &&
    body.advertising_company !== null &&
    body.advertising_company !== "" &&
    (!/^\d+$/.test(String(body.advertising_company)) ||
      !Number.isSafeInteger(Number(body.advertising_company)))
  ) {
    return "رقم شركة الدعاية غير صحيح.";
  }

  return null;
}

function validatePersonBody(body, nationalId) {
  return validateBody({
    ...body,
    national_id_number: nationalId,
    incident_date: null,
    value_of_stolen_goods: null,
    permit_issue_date: null,
  });
}

/* -------------------------------------------------------------------------- */
/* SQL Binding                                                                */
/* -------------------------------------------------------------------------- */

function bindPerson(request, body) {
  const job = clean(body.job);

  // العميل يكون نوع ملفه 25 دائمًا.
  const fileType = job === "عميل" ? "25" : clean(body.file_type);

  request.input("name", sql.NVarChar(255), clean(body.name));

  request.input("nationalId", sql.NVarChar(50), clean(body.national_id_number));

  request.input(
    "guarantorNationalIdNumber",
    sql.NVarChar(50),
    clean(body.guarantor_national_id_number),
  );

  request.input(
    "hasGuarantorNationalIdNumber",
    sql.Bit,
    Object.prototype.hasOwnProperty.call(body, "guarantor_national_id_number"),
  );

  request.input("birthDate", sql.Date, parseDate(body.birth_date));

  request.input("birthPlace", sql.NVarChar(255), clean(body.birth_place));

  request.input("job", sql.NVarChar(100), job);

  request.input("companyId", sql.NVarChar(100), clean(body.company_name));

  request.input(
    "companyDisplayName",
    sql.NVarChar(255),
    clean(body.company_display_name),
  );

  request.input(
    "advertisingCompanyId",
    sql.Int,
    clean(body.advertising_company) === null
      ? null
      : Number(body.advertising_company),
  );

  request.input(
    "advertisingCompanyName",
    sql.NVarChar(255),
    clean(body.advertising_company_name),
  );

  request.input("branch", sql.NVarChar(255), clean(body.branch));

  request.input("branchName", sql.NVarChar(255), clean(body.branch_name));

  request.input("governorate", sql.NVarChar(100), clean(body.governorate));

  // المنطقة محفوظة في security_persons.
  request.input("area", sql.NVarChar(150), clean(body.area));

  request.input("fileType", sql.NVarChar(100), fileType);

  request.input("securityStatus", sql.NVarChar(50), getSecurityStatus(body));

  request.input("notes", sql.NVarChar(sql.MAX), clean(body.notes));
}

function bindIncident(request, body) {
  const amount = clean(body.value_of_stolen_goods);

  request.input("stolenGoods", sql.NVarChar(sql.MAX), clean(body.stolen_goods));

  request.input(
    "stolenGoodsValue",
    sql.Decimal(18, 2),
    amount === null ? null : Number(amount),
  );

  request.input("incidentDate", sql.Date, parseDate(body.incident_date));

  request.input(
    "incidentBranch",
    sql.NVarChar(255),
    clean(body.incident_branch) || clean(body.branch),
  );

  request.input(
    "incidentNotes",
    sql.NVarChar(sql.MAX),
    clean(body.incident_notes),
  );
}

// Serializes permit-number allocation and validates custom numbers in the same transaction.
async function lockPermitNumberSequence(transaction) {
  const lockResult = await new sql.Request(transaction)
    .input("resource", sql.NVarChar(255), "security_permit_number_sequence")
    .query(`
      DECLARE @lockResult INT;
      EXEC @lockResult = sys.sp_getapplock
        @Resource = @resource,
        @LockMode = 'Exclusive',
        @LockOwner = 'Transaction',
        @LockTimeout = 15000;
      SELECT @lockResult AS lock_result;
    `);

  if (Number(lockResult.recordset?.[0]?.lock_result) < 0) {
    throw new Error("تعذر حجز ترقيم التصاريح. حاول مرة أخرى.");
  }
}

async function getNextPermitNumberFromTransaction(transaction) {
  const result = await new sql.Request(transaction).query(`
    SELECT MAX(TRY_CONVERT(BIGINT, LTRIM(RTRIM(permit_number)))) AS max_number
    FROM dbo.security_permits WITH (UPDLOCK, HOLDLOCK)
    WHERE TRY_CONVERT(BIGINT, LTRIM(RTRIM(permit_number))) BETWEEN 46197 AND 49999;
  `);

  const nextNumber = Math.max(46197, Number(result.recordset?.[0]?.max_number) || 0) + 1;
  if (nextNumber > 49999) {
    const error = new Error("وصل ترقيم التصاريح إلى الحد الأقصى للنطاق الحالي لترقيم التصاريح.");
    error.statusCode = 400;
    throw error;
  }
  return String(nextNumber);
}

async function resolvePermitNumber(transaction, requestedNumber, excludePermitId = null) {
  await lockPermitNumberSequence(transaction);

  const permitNumber = clean(requestedNumber) || await getNextPermitNumberFromTransaction(transaction);

  if (!/^\d{1,5}$/.test(permitNumber)) {
    const error = new Error("رقم التصريح يجب أن يحتوي على أرقام فقط.");
    error.statusCode = 400;
    throw error;
  }

  const duplicateRequest = new sql.Request(transaction)
    .input("permitNumber", sql.NVarChar(50), permitNumber);

  let excludeSql = "";
  if (excludePermitId !== null) {
    duplicateRequest.input("excludePermitId", sql.Int, excludePermitId);
    excludeSql = "AND id <> @excludePermitId";
  }

  const duplicate = await duplicateRequest.query(`
    SELECT TOP 1 id
    FROM dbo.security_permits WITH (UPDLOCK, HOLDLOCK)
    WHERE LTRIM(RTRIM(permit_number)) = @permitNumber
    ${excludeSql};
  `);

  if (duplicate.recordset.length) {
    const error = new Error("رقم التصريح مستخدم بالفعل. اختر رقمًا آخر.");
    error.statusCode = 409;
    throw error;
  }

  return permitNumber;
}

export async function getNextSecurityPermitNumber(req, res) {
  try {
    const pool = await retailPoolPromise;
    const result = await pool.request().query(`
      SELECT MAX(TRY_CONVERT(BIGINT, LTRIM(RTRIM(permit_number)))) AS max_number
      FROM dbo.security_permits
      WHERE TRY_CONVERT(BIGINT, LTRIM(RTRIM(permit_number))) BETWEEN 46197 AND 49999;
    `);
    const nextNumber = Math.max(46197, Number(result.recordset?.[0]?.max_number) || 0) + 1;
    if (nextNumber > 49999) {
      return res.status(400).json({ success: false, message: "وصل ترقيم التصاريح إلى الحد الأقصى للنطاق الحالي لترقيم التصاريح." });
    }
    return res.json({ success: true, permit_number: String(nextNumber) });
  } catch (error) {
    return sendServerError(res, error, "تجهيز رقم التصريح التالي");
  }
}

function bindPermit(request, body) {
  request.input("permitNumber", sql.NVarChar(50), clean(body.permit_number));

  request.input(
    "permitCompanyName",
    sql.NVarChar(255),
    clean(body.permit_company_name) || clean(body.company_display_name),
  );

  request.input("permitIssueDate", sql.Date, parseDate(body.permit_issue_date));

  request.input(
    "permitBranch",
    sql.NVarChar(255),
    clean(body.permit_branch) || clean(body.branch),
  );

  request.input("permitNotes", sql.NVarChar(sql.MAX), clean(body.permit_notes));
}

function hasIncidentData(body) {
  return Boolean(
    clean(body.stolen_goods) ||
    clean(body.value_of_stolen_goods) ||
    clean(body.incident_date) ||
    clean(body.incident_notes) ||
    clean(body.incident_branch),
  );
}

function hasPermitData(body) {
  // A permit is created only when actual permit details are supplied.
  // Notes alone must not create an otherwise empty permit.
  return Boolean(
    clean(body.permit_company_name) ||
    clean(body.permit_issue_date) ||
    clean(body.permit_branch),
  );
}

/* -------------------------------------------------------------------------- */
/* Status History                                                             */
/* -------------------------------------------------------------------------- */

async function saveStatusHistory(
  transaction,
  personId,
  oldStatus,
  newStatus,
  reason,
  changedBy,
) {
  if (oldStatus === newStatus) return;

  const request = new sql.Request(transaction);

  request.input("personId", sql.Int, personId);

  request.input("oldStatus", sql.NVarChar(50), oldStatus);

  request.input("newStatus", sql.NVarChar(50), newStatus);

  request.input("reason", sql.NVarChar(sql.MAX), clean(reason));

  const userId = Number(changedBy);

  request.input(
    "changedBy",
    sql.Int,
    Number.isSafeInteger(userId) && userId > 0 ? userId : null,
  );

  await request.query(`
    INSERT INTO dbo.security_status_history (
      security_person_id,
      old_status,
      new_status,
      reason,
      changed_by
    )
    VALUES (
      @personId,
      @oldStatus,
      @newStatus,
      @reason,
      @changedBy
    );
  `);
}

/* -------------------------------------------------------------------------- */
/* Coordinator Synchronization                                                */
/* -------------------------------------------------------------------------- */

async function updateCoordinatorStatusInTransaction(
  transaction,
  nationalId,
  securityStatus,
  note = null,
) {
  const normalizedNationalId = clean(nationalId);

  if (!validNationalId(normalizedNationalId)) {
    throw new Error("National ID is invalid.");
  }

  if (!VALID_STATUSES.includes(securityStatus)) {
    throw new Error("Invalid security status.");
  }

  const request = new sql.Request(transaction);
  request.input("nationalId", sql.NVarChar(50), normalizedNationalId);
  request.input("securityStatus", sql.NVarChar(50), securityStatus);
  request.input("note", sql.NVarChar(sql.MAX), clean(note));

  const result = await request.query(`
    DECLARE @CoordinatorRows INT = 0;
    DECLARE @TemporaryCoordinatorRows INT = 0;

    UPDATE dbo.coordinator
    SET
      security_situation = @securityStatus,
      notes = CASE
        WHEN @note IS NULL THEN notes
        WHEN notes IS NULL OR LTRIM(RTRIM(notes)) = '' THEN @note
        ELSE CONCAT(notes, CHAR(13), CHAR(10), @note)
      END
    WHERE LTRIM(RTRIM(national_id_number)) = @nationalId;

    SET @CoordinatorRows = @@ROWCOUNT;

    UPDATE dbo.temporary_coordinator
    SET
      Security_Situation = @securityStatus,
      notes = CASE
        WHEN @note IS NULL THEN notes
        WHEN notes IS NULL OR LTRIM(RTRIM(notes)) = '' THEN @note
        ELSE CONCAT(notes, CHAR(13), CHAR(10), @note)
      END
    WHERE
      LTRIM(RTRIM(national_id_number)) = @nationalId
      AND ISNULL(isdeleted, 0) = 0;

    SET @TemporaryCoordinatorRows = @@ROWCOUNT;

    SELECT
      @CoordinatorRows AS coordinator_rows,
      @TemporaryCoordinatorRows AS temporary_coordinator_rows;
  `);

  const counts = result.recordset?.[0] || {};

  return {
    national_id_number: normalizedNationalId,
    security_status: securityStatus,
    coordinator_rows: Number(counts.coordinator_rows || 0),
    temporary_coordinator_rows: Number(counts.temporary_coordinator_rows || 0),
  };
}

/* -------------------------------------------------------------------------- */
/* GET /security/coordinators                                                 */
/* -------------------------------------------------------------------------- */

export async function getSecurityCoordinators(req, res) {
  try {
    const pool = await retailPoolPromise;

    const result = await pool.request().query(`
      SELECT
        c.id,
        c.code,
        c.name,
        c.job,
        c.company_name,
        c.national_id_number,
        c.mobile,
        sp.area AS area,
        c.governorate,
        c.notes,
        c.security_situation,
        c.advertising_company_id,
        c.branch,

        N'permanent' AS source_type,

        sp.id AS security_person_id,

        COALESCE(
          NULLIF(LTRIM(RTRIM(sp.security_situation)), N''),
          NULLIF(LTRIM(RTRIM(c.security_situation)), N''),
          N'غير محدد'
        ) AS security_status,

        COALESCE(
          NULLIF(LTRIM(RTRIM(sp.notes)), N''),
          permit_notes.notes,
          NULLIF(LTRIM(RTRIM(c.notes)), N''),
          N''
        ) AS security_notes

      FROM dbo.coordinator c

      OUTER APPLY (
        SELECT TOP (1)
          sp0.id,
          sp0.area,
          sp0.security_situation,
          sp0.notes
        FROM dbo.security_persons sp0
        WHERE
          LTRIM(RTRIM(sp0.national_id_number)) =
            LTRIM(RTRIM(c.national_id_number))
          AND ISNULL(sp0.is_deleted, 0) = 0
        ORDER BY sp0.updated_at DESC, sp0.id DESC
      ) sp

      OUTER APPLY (
        SELECT
          STRING_AGG(
            CAST(NULLIF(LTRIM(RTRIM(pm.notes)), N'') AS NVARCHAR(MAX)),
            NCHAR(13) + NCHAR(10)
          ) AS notes
        FROM dbo.security_permits pm
        WHERE pm.security_person_id = sp.id
          AND NULLIF(LTRIM(RTRIM(pm.notes)), N'') IS NOT NULL
      ) permit_notes

      WHERE
        c.national_id_number IS NOT NULL
        AND LTRIM(RTRIM(c.national_id_number)) <> ''
        AND LTRIM(RTRIM(c.name)) <> ''
        AND LTRIM(RTRIM(c.job)) IN (
          N'مندوب',
          N'مندوبة',
          N'منسق',
          N'منسقة'
        )
        AND COALESCE(
          NULLIF(LTRIM(RTRIM(sp.security_situation)), N''),
          NULLIF(LTRIM(RTRIM(c.security_situation)), N''),
          N'غير محدد'
        ) IN (
          N'غير محدد',
          N'تحت المراجعة'
        )

      UNION ALL

      SELECT
        tc.id,
        CAST(NULL AS NVARCHAR(100)) AS code,
        tc.name,
        N'منسق' AS job,
        CAST(tc.mother_company AS NVARCHAR(255)) AS company_name,
        tc.national_id_number,
        CAST(NULL AS NVARCHAR(100)) AS mobile,
        CAST(NULL AS NVARCHAR(150)) AS area,
        CAST(NULL AS NVARCHAR(100)) AS governorate,
        tc.notes,
        tc.Security_Situation AS security_situation,
        tc.advertising_company_id,
        tc.branch,

        N'temporary' AS source_type,

        sp.id AS security_person_id,

        COALESCE(
          NULLIF(LTRIM(RTRIM(sp.security_situation)), N''),
          NULLIF(LTRIM(RTRIM(tc.Security_Situation)), N''),
          N'غير محدد'
        ) AS security_status,

        COALESCE(
          NULLIF(LTRIM(RTRIM(sp.notes)), N''),
          permit_notes.notes,
          NULLIF(LTRIM(RTRIM(tc.notes)), N''),
          N''
        ) AS security_notes

      FROM dbo.temporary_coordinator tc

      OUTER APPLY (
        SELECT TOP (1)
          sp0.id,
          sp0.area,
          sp0.security_situation,
          sp0.notes
        FROM dbo.security_persons sp0
        WHERE
          LTRIM(RTRIM(sp0.national_id_number)) =
            LTRIM(RTRIM(tc.national_id_number))
          AND ISNULL(sp0.is_deleted, 0) = 0
        ORDER BY sp0.updated_at DESC, sp0.id DESC
      ) sp

      OUTER APPLY (
        SELECT
          STRING_AGG(
            CAST(NULLIF(LTRIM(RTRIM(pm.notes)), N'') AS NVARCHAR(MAX)),
            NCHAR(13) + NCHAR(10)
          ) AS notes
        FROM dbo.security_permits pm
        WHERE pm.security_person_id = sp.id
          AND NULLIF(LTRIM(RTRIM(pm.notes)), N'') IS NOT NULL
      ) permit_notes

      WHERE
        ISNULL(tc.isdeleted, 0) = 0
        AND tc.national_id_number IS NOT NULL
        AND LTRIM(RTRIM(tc.national_id_number)) <> ''
        AND LTRIM(RTRIM(tc.name)) <> ''
        AND COALESCE(
          NULLIF(LTRIM(RTRIM(sp.security_situation)), N''),
          NULLIF(LTRIM(RTRIM(tc.Security_Situation)), N''),
          N'غير محدد'
        ) IN (
          N'غير محدد',
          N'تحت المراجعة'
        )

      ORDER BY id DESC;
    `);

    const rows = result.recordset || [];

    // Permanent coordinators have priority over temporary ones.
    rows.sort((a, b) => {
      if (a.source_type !== b.source_type) {
        return a.source_type === "permanent" ? -1 : 1;
      }

      return Number(b.id) - Number(a.id);
    });

    // Prevent duplicate national IDs.
    const seenNationalIds = new Set();

    const coordinators = rows
      .map((row) => ({
        ...normalizeCoordinator(row),

        source_type: row.source_type,
        source_label: getSourceLabel(row.source_type),

        security_person_id: row.security_person_id ?? null,
        security_status: row.security_status || "غير محدد",
        security_notes: row.security_notes || "",
        notes: row.security_notes || "",

        already_imported: Boolean(row.security_person_id),
        deleted_security_record: false,
      }))
      .filter((item) => {
        if (!validNationalId(item.national_id_number)) return false;
        if (!VALID_JOBS.includes(item.job)) return false;
        if (!item.name) return false;

        const nationalId = item.national_id_number;

        if (seenNationalIds.has(nationalId)) return false;

        seenNationalIds.add(nationalId);

        return true;
      });

    return res.json({
      success: true,
      coordinators,
      total: coordinators.length,

      imported: coordinators.filter((item) => item.already_imported).length,

      not_imported: coordinators.filter((item) => !item.already_imported)
        .length,

      deleted_records: 0,
    });
  } catch (error) {
    return sendServerError(res, error, "تحميل المناديب والمنسقين");
  }
}

/* -------------------------------------------------------------------------- */
/* POST /security/import-coordinators                                         */
/* -------------------------------------------------------------------------- */
export async function importSecurityCoordinators(req, res) {
  let transaction;

  try {
    const pool = await retailPoolPromise;

    const reviews = Array.isArray(req.body?.reviews) ? req.body.reviews : [];

    const hasNationalIds = Array.isArray(req.body?.national_ids);

    const requestedIds = hasNationalIds
      ? new Set(req.body.national_ids.map(clean).filter(validNationalId))
      : null;

    // لا توجد مراجعات لإجرائها
    if (reviews.length === 0) {
      return res.status(400).json({
        success: false,
        message: "لا توجد مراجعات لتحديثها.",
      });
    }

    // منع تكرار الرقم القومي في نفس الطلب
    const uniqueReviews = [];
    const seenNationalIds = new Set();

    for (const review of reviews) {
      const nationalId = clean(review?.national_id_number);

      if (!validNationalId(nationalId)) {
        uniqueReviews.push(review);
        continue;
      }

      if (seenNationalIds.has(nationalId)) {
        continue;
      }

      seenNationalIds.add(nationalId);

      // التأكد أن الرقم القومي ضمن الأرقام المحددة في الطلب
      if (requestedIds && !requestedIds.has(nationalId)) {
        continue;
      }

      uniqueReviews.push(review);
    }

    transaction = new sql.Transaction(pool);

    await transaction.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);

    let updatedReviewsCount = 0;
    let skippedCount = 0;

    const reviewResults = [];

    for (const review of uniqueReviews) {
      const nationalId = clean(review?.national_id_number);
      const status = clean(review?.security_status);

      const reviewNote = clean(review?.notes ?? review?.review_notes);

      if (!validNationalId(nationalId)) {
        skippedCount++;

        reviewResults.push({
          national_id_number: nationalId,
          success: false,
          message: "الرقم القومي غير صحيح.",
        });

        continue;
      }

      if (!VALID_STATUSES.includes(status)) {
        skippedCount++;

        reviewResults.push({
          national_id_number: nationalId,
          success: false,
          message: "الموقف الأمني غير صحيح.",
        });

        continue;
      }

      // البحث عن سجل أمني موجود ونشط فقط
      const personResult = await new sql.Request(transaction).input(
        "nationalId",
        sql.NVarChar(50),
        nationalId,
      ).query(`
          SELECT TOP 1
            id,
            name,
            security_situation,
            notes
          FROM dbo.security_persons WITH (UPDLOCK, HOLDLOCK)
          WHERE
            LTRIM(RTRIM(national_id_number)) = @nationalId
            AND ISNULL(is_deleted, 0) = 0
          ORDER BY
            updated_at DESC,
            id DESC;
        `);

      // لا يتم إنشاء سجل جديد إذا لم يكن موجودًا
      if (!personResult.recordset.length) {
        skippedCount++;

        reviewResults.push({
          national_id_number: nationalId,
          success: false,
          message: "لا يوجد سجل أمني نشط لهذا الرقم القومي.",
        });

        continue;
      }

      const person = personResult.recordset[0];

      const oldStatus = clean(person.security_situation) || "غير محدد";

      // الاحتفاظ بالملاحظات السابقة وإضافة الملاحظة الجديدة
      const updatedNotes = appendNote(person.notes, reviewNote);

      // تحديث السجل الأمني الموجود فقط
      await new sql.Request(transaction)
        .input("personId", sql.Int, person.id)
        .input("status", sql.NVarChar(50), status)
        .input("notes", sql.NVarChar(sql.MAX), updatedNotes).query(`
          UPDATE dbo.security_persons
          SET
            security_situation = @status,
            notes = @notes,
            updated_at = SYSDATETIME()
          WHERE
            id = @personId
            AND ISNULL(is_deleted, 0) = 0;
        `);

      // حفظ تاريخ تغيير الحالة
      await saveStatusHistory(
        transaction,
        person.id,
        oldStatus,
        status,
        reviewNote,
        req.user?.id,
      );

      // مزامنة الحالة مع سجل المنسق الموجود
      const synchronization = await updateCoordinatorStatusInTransaction(
        transaction,
        nationalId,
        status,
        reviewNote,
      );

      updatedReviewsCount++;

      reviewResults.push({
        national_id_number: nationalId,
        name: person.name,
        success: true,
        old_status: oldStatus,
        security_status: status,
        synchronization,
      });
    }

    await transaction.commit();
    transaction = null;

    return res.status(200).json({
      success: true,
      message: "تم تحديث الحالات الأمنية بنجاح.",

      updated_reviews_count: updatedReviewsCount,
      skipped_count: skippedCount,

      total_requested: uniqueReviews.length,

      reviews: reviewResults,
    });
  } catch (error) {
    await rollbackSafely(transaction);

    return sendServerError(res, error, "تحديث الحالات الأمنية للمنسقين");
  }
}

/* -------------------------------------------------------------------------- */
/* PUT /security/coordinators/:nationalId                                     */
/* -------------------------------------------------------------------------- */

export async function updateCoordinatorSecurity(req, res) {
  const nationalId = clean(req.params.nationalId);
  const requestedStatus = clean(req.body?.security_status);
  const newNote = clean(req.body?.note);
  const updateStatus = req.body?.update_status !== false;

  if (!validNationalId(nationalId)) {
    return res.status(400).json({
      success: false,
      message: "الرقم القومي غير صحيح.",
    });
  }

  if (!updateStatus && !newNote) {
    return res.status(400).json({
      success: false,
      message: "يرجى إدخال ملاحظة أو اختيار تحديث الحالة.",
    });
  }

  if (updateStatus && !VALID_STATUSES.includes(requestedStatus)) {
    return res.status(400).json({
      success: false,
      message: "الموقف الأمني غير صحيح.",
    });
  }

  let transaction;

  try {
    const pool = await retailPoolPromise;

    transaction = new sql.Transaction(pool);

    await transaction.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);

    const existing = await new sql.Request(transaction).input(
      "nationalId",
      sql.NVarChar(50),
      nationalId,
    ).query(`
        SELECT TOP 1
          id,
          security_situation,
          notes
        FROM dbo.security_persons WITH (UPDLOCK, HOLDLOCK)
        WHERE
          LTRIM(RTRIM(national_id_number)) = @nationalId
          AND ISNULL(is_deleted, 0) = 0;
      `);

    if (!existing.recordset.length) {
      await rollbackSafely(transaction);
      transaction = null;

      return res.status(404).json({
        success: false,
        message: "المنسق غير موجود في سجلات الأمن. استورده أولاً.",
      });
    }

    const person = existing.recordset[0];

    const oldStatus = clean(person.security_situation) || "غير محدد";

    const finalStatus = updateStatus ? requestedStatus : oldStatus;

    const updatedNotes = appendNote(person.notes, newNote);

    await new sql.Request(transaction)
      .input("personId", sql.Int, person.id)
      .input("securityStatus", sql.NVarChar(50), finalStatus)
      .input("notes", sql.NVarChar(sql.MAX), updatedNotes).query(`
        UPDATE dbo.security_persons
        SET
          security_situation = @securityStatus,
          notes = @notes,
          updated_at = SYSDATETIME()
        WHERE id = @personId;
      `);

    await saveStatusHistory(
      transaction,
      person.id,
      oldStatus,
      finalStatus,
      newNote,
      req.user?.id,
    );

    const synchronization = await updateCoordinatorStatusInTransaction(
      transaction,
      nationalId,
      finalStatus,
      newNote,
    );

    await transaction.commit();
    transaction = null;

    return res.json({
      success: true,
      message: "تم تحديث الموقف الأمني بنجاح.",
      national_id_number: nationalId,
      old_status: oldStatus,
      security_status: finalStatus,
      notes: updatedNotes,
      synchronization,
    });
  } catch (error) {
    await rollbackSafely(transaction);

    return sendServerError(res, error, "تحديث موقف المنسق الأمني");
  }
}

/* -------------------------------------------------------------------------- */
/* GET /security                                                              */
/* كل شخص يظهر مرة واحدة مع تجميع جميع الوقائع والتصاريح                      */
/* -------------------------------------------------------------------------- */


export async function getSecurityRecords(req, res) {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);

    const limit = Math.min(
      MAX_PAGE_SIZE,
      Math.max(1, parseInt(req.query.limit, 10) || DEFAULT_PAGE_SIZE),
    );

    const offset = (page - 1) * limit;

    if (!Number.isSafeInteger(offset) || offset > 2147483647) {
      return res.status(400).json({
        success: false,
        message: "رقم الصفحة كبير جدًا.",
      });
    }

    const getFilterValue = (...values) => {
      for (const value of values) {
        const normalized = clean(value);

        if (
          normalized &&
          !["all", "كل", "الكل", "جميع", "جميع السجلات"].includes(
            normalized.toLowerCase(),
          )
        ) {
          return normalized;
        }
      }

      return null;
    };

    const search = getFilterValue(req.query.search, req.query.q);

    const job = getFilterValue(
      req.query.job,
      req.query.job_type,
      req.query.person_job,
    );

    const status = getFilterValue(
      req.query.status,
      req.query.security_status,
      req.query.security_situation,
    );

    const fileType = getFilterValue(
      req.query.file_type,
      req.query.fileType,
      req.query.filetype,
    );

    const pool = await retailPoolPromise;
    const request = pool.request();

    request.timeout = 120000;

    request.input(
      "search",
      sql.NVarChar(255),
      search ? `%${search}%` : null,
    );

    request.input("job", sql.NVarChar(100), job);
    request.input("status", sql.NVarChar(50), status);
    request.input("fileType", sql.NVarChar(100), fileType);
    request.input("offset", sql.Int, offset);
    request.input("limit", sql.Int, limit);

    const result = await request.query(`
      SET NOCOUNT ON;

      DECLARE @NormalizedJob NVARCHAR(100) =
        REPLACE(
          REPLACE(LTRIM(RTRIM(ISNULL(@job, N''))), N' ', N''),
          N'ـ',
          N''
        );

      DECLARE @NormalizedStatus NVARCHAR(50) =
        REPLACE(
          REPLACE(LTRIM(RTRIM(ISNULL(@status, N''))), N' ', N''),
          N'ـ',
          N''
        );

      DECLARE @NormalizedFileType NVARCHAR(100) =
        REPLACE(
          REPLACE(LTRIM(RTRIM(ISNULL(@fileType, N''))), N' ', N''),
          N'ـ',
          N''
        );

      /* =========================================================
         1. تجميع الوقائع والتصاريح مرة واحدة
      ========================================================= */

      SELECT
        i.security_person_id,
        COUNT_BIG(*) AS incident_count,
        MAX(i.incident_date) AS latest_incident_date
      INTO #IncidentSummary
      FROM dbo.security_incidents i
      GROUP BY i.security_person_id;

      SELECT
        pm.security_person_id,
        COUNT_BIG(*) AS permit_count,
        MAX(pm.issue_date) AS latest_permit_date
      INTO #PermitSummary
      FROM dbo.security_permits pm
      GROUP BY pm.security_person_id;

      /* =========================================================
         2. بيانات الأشخاص وتصنيفاتهم
      ========================================================= */

      SELECT
        p.id,
        p.id AS person_id,
        p.id AS serial_number,

        p.name,
        p.national_id_number,
        p.guarantor_national_id_number,
        p.birth_date,
        p.birth_place,
        p.job,
        p.company_id,
        p.company_display_name,
        p.advertising_company_id,
        p.advertising_company_name,
        p.area,
        p.governorate,
        p.branch AS person_branch,
        p.branch_name,

        CASE
          WHEN n.normalized_notes LIKE N'%ممنوع%'
            THEN N'بلوك'

          WHEN n.normalized_notes LIKE N'%تمأخذجزاءبسبب%'
            THEN N'تحت المراجعة'

          WHEN n.normalized_notes LIKE N'%لامانع%'
            THEN N'سليم'

          ELSE COALESCE(
            NULLIF(LTRIM(RTRIM(p.security_situation)), N''),
            N'غير محدد'
          )
        END AS security_situation,

        CASE
          WHEN LTRIM(RTRIM(ISNULL(p.job, N''))) = N'عميل'
            THEN N'25'

          WHEN ISNULL(ins.incident_count, 0) > 0
            AND ISNULL(per.permit_count, 0) > 0
            THEN N'25، مناديب/ منسقين'

          WHEN ISNULL(ins.incident_count, 0) > 0
            THEN N'25'

          WHEN ISNULL(per.permit_count, 0) > 0
            THEN N'مناديب/ منسقين'

          ELSE COALESCE(
            NULLIF(LTRIM(RTRIM(p.file_type)), N''),
            N'غير محدد'
          )
        END AS file_type,

        CASE
          WHEN LTRIM(RTRIM(ISNULL(p.job, N''))) = N'عميل'
            THEN N'عميل'

          WHEN ISNULL(ins.incident_count, 0) > 0
            AND ISNULL(per.permit_count, 0) > 0
            THEN N'واقعة وتصريح'

          WHEN ISNULL(ins.incident_count, 0) > 0
            THEN N'واقعة'

          WHEN ISNULL(per.permit_count, 0) > 0
            THEN N'تصريح'

          ELSE N'شخص'
        END AS record_type_name,

        N'person' AS record_type,

        NULLIF(LTRIM(RTRIM(p.notes)), N'') AS notes,

        ISNULL(ins.incident_count, 0) AS incident_count,
        ISNULL(per.permit_count, 0) AS permit_count

      INTO #PersonBase

      FROM dbo.security_persons p

      LEFT JOIN #IncidentSummary ins
        ON ins.security_person_id = p.id

      LEFT JOIN #PermitSummary per
        ON per.security_person_id = p.id

      CROSS APPLY (
        SELECT
          REPLACE(
            REPLACE(
              REPLACE(
                REPLACE(ISNULL(p.notes, N''), N' ', N''),
                NCHAR(9), N''
              ),
              NCHAR(10), N''
            ),
            NCHAR(13), N''
          ) AS normalized_notes
      ) n

      WHERE ISNULL(p.is_deleted, 0) = 0;

      /* =========================================================
         3. تطبيق البحث والفلاتر
      ========================================================= */

      SELECT r.*
      INTO #FilteredRecords

      FROM #PersonBase r

      WHERE
        (
          @job IS NULL

          OR REPLACE(
            REPLACE(
              LTRIM(RTRIM(ISNULL(r.job, N''))),
              N' ',
              N''
            ),
            N'ـ',
            N''
          ) = @NormalizedJob
        )

        AND (
          @status IS NULL

          OR REPLACE(
            REPLACE(
              LTRIM(RTRIM(ISNULL(r.security_situation, N'غير محدد'))),
              N' ',
              N''
            ),
            N'ـ',
            N''
          ) = @NormalizedStatus
        )

        AND (
          @fileType IS NULL

          OR (
            @NormalizedFileType = N'25'

            AND (
              LTRIM(RTRIM(ISNULL(r.job, N''))) = N'عميل'
              OR r.incident_count > 0
            )
          )

          OR (
            @NormalizedFileType IN (
              N'مناديب/منسقين',
              N'مناديب/منسق'
            )

            AND (
              r.permit_count > 0

              OR REPLACE(
                REPLACE(
                  LTRIM(RTRIM(ISNULL(r.file_type, N''))),
                  N' ',
                  N''
                ),
                N'ـ',
                N''
              ) IN (
                N'مناديب/منسقين',
                N'مناديب/منسق'
              )
            )
          )

          OR @NormalizedFileType = REPLACE(
            REPLACE(
              LTRIM(RTRIM(ISNULL(r.file_type, N''))),
              N' ',
              N''
            ),
            N'ـ',
            N''
          )
        )

        AND (
          @search IS NULL

          OR ISNULL(r.name, N'') LIKE @search
          OR ISNULL(r.national_id_number, N'') LIKE @search
          OR ISNULL(r.guarantor_national_id_number, N'') LIKE @search
          OR ISNULL(r.area, N'') LIKE @search
          OR ISNULL(r.governorate, N'') LIKE @search
          OR CONVERT(NVARCHAR(20), r.person_id) LIKE @search
          OR ISNULL(r.notes, N'') LIKE @search
          OR ISNULL(r.person_branch, N'') LIKE @search
          OR ISNULL(r.branch_name, N'') LIKE @search
          OR ISNULL(r.company_display_name, N'') LIKE @search
          OR ISNULL(r.advertising_company_name, N'') LIKE @search
          OR ISNULL(r.file_type, N'') LIKE @search

          OR EXISTS (
            SELECT 1
            FROM dbo.security_incidents si
            WHERE si.security_person_id = r.person_id
              AND (
                ISNULL(si.branch, N'') LIKE @search
                OR ISNULL(si.stolen_goods, N'') LIKE @search
                OR ISNULL(
                  CONVERT(NVARCHAR(100), si.stolen_goods_value),
                  N''
                ) LIKE @search
                OR ISNULL(
                  CONVERT(NVARCHAR(10), si.incident_date, 23),
                  N''
                ) LIKE @search
                OR CONVERT(NVARCHAR(20), si.id) LIKE @search
              )
          )

          OR EXISTS (
            SELECT 1
            FROM dbo.security_permits spm
            WHERE spm.security_person_id = r.person_id
              AND (
                ISNULL(spm.permit_number, N'') LIKE @search
                OR ISNULL(spm.company_name, N'') LIKE @search
                OR ISNULL(spm.branch, N'') LIKE @search
                OR ISNULL(
                  CONVERT(NVARCHAR(10), spm.issue_date, 23),
                  N''
                ) LIKE @search
                OR CONVERT(NVARCHAR(20), spm.id) LIKE @search
              )
          )
        );

      /* =========================================================
         4. حساب العدد الإجمالي والصفحة المطلوبة
      ========================================================= */

      DECLARE @Total BIGINT;

      SELECT @Total = COUNT_BIG(*)
      FROM #FilteredRecords;

      SELECT *
      INTO #PageRecords

      FROM (
        SELECT *
        FROM #FilteredRecords
        ORDER BY person_id DESC
        OFFSET @offset ROWS
        FETCH NEXT @limit ROWS ONLY
      ) AS pageData;

      /* =========================================================
         5. تجميع تفاصيل الوقائع للصفحة فقط
      ========================================================= */

      SELECT
        i.security_person_id,

        COUNT_BIG(*) AS total_incidents,

        MAX(i.incident_date) AS latest_incident_date,

        (
          SELECT
            i2.id,
            i2.security_person_id,
            i2.branch,
            i2.stolen_goods,
            i2.stolen_goods_value,
            i2.incident_date,
            i2.notes,
            N'25' AS file_type,
            N'incident' AS record_type

          FROM dbo.security_incidents i2

          WHERE i2.security_person_id = i.security_person_id

          ORDER BY i2.incident_date DESC, i2.id DESC

          FOR JSON PATH
        ) AS incidents_json,

        STRING_AGG(
          CAST(i.id AS NVARCHAR(MAX)),
          N'، '
        ) AS incident_ids,

        STRING_AGG(
          CAST(i.branch AS NVARCHAR(MAX)),
          NCHAR(13) + NCHAR(10)
        ) AS incident_branch,

        STRING_AGG(
          CAST(i.stolen_goods AS NVARCHAR(MAX)),
          NCHAR(13) + NCHAR(10)
        ) AS stolen_goods,

        STRING_AGG(
          CAST(i.stolen_goods_value AS NVARCHAR(MAX)),
          NCHAR(13) + NCHAR(10)
        ) AS stolen_goods_value,

        STRING_AGG(
          CONVERT(NVARCHAR(10), i.incident_date, 23),
          NCHAR(13) + NCHAR(10)
        ) AS incident_dates,

        STRING_AGG(
          CAST(NULLIF(LTRIM(RTRIM(i.notes)), N'') AS NVARCHAR(MAX)),
          NCHAR(13) + NCHAR(10)
        ) AS incident_notes

      INTO #PageIncidents

      FROM dbo.security_incidents i

      INNER JOIN #PageRecords p
        ON p.person_id = i.security_person_id

      GROUP BY i.security_person_id;

      /* =========================================================
         6. تجميع تفاصيل التصاريح للصفحة فقط
      ========================================================= */

      SELECT
        pm.security_person_id,

        COUNT_BIG(*) AS total_permits,

        MAX(pm.issue_date) AS latest_permit_date,

        (
          SELECT
            pm2.id,
            pm2.security_person_id,
            pm2.permit_number,
            pm2.company_name,
            pm2.issue_date,
            pm2.branch,
            pm2.notes,
            N'مناديب/ منسقين' AS file_type,
            N'permit' AS record_type

          FROM dbo.security_permits pm2

          WHERE pm2.security_person_id = pm.security_person_id

          ORDER BY pm2.issue_date DESC, pm2.id DESC

          FOR JSON PATH
        ) AS permits_json,

        STRING_AGG(
          CAST(pm.permit_number AS NVARCHAR(MAX)),
          NCHAR(13) + NCHAR(10)
        ) AS permit_number,

        STRING_AGG(
          CAST(pm.id AS NVARCHAR(MAX)),
          N'، '
        ) AS permit_ids,

        STRING_AGG(
          CAST(pm.company_name AS NVARCHAR(MAX)),
          NCHAR(13) + NCHAR(10)
        ) AS permit_company_name,

        STRING_AGG(
          CONVERT(NVARCHAR(10), pm.issue_date, 23),
          NCHAR(13) + NCHAR(10)
        ) AS permit_issue_dates,

        STRING_AGG(
          CAST(pm.branch AS NVARCHAR(MAX)),
          NCHAR(13) + NCHAR(10)
        ) AS permit_branch,

        STRING_AGG(
          CAST(NULLIF(LTRIM(RTRIM(pm.notes)), N'') AS NVARCHAR(MAX)),
          NCHAR(13) + NCHAR(10)
        ) AS permit_notes

      INTO #PagePermits

      FROM dbo.security_permits pm

      INNER JOIN #PageRecords p
        ON p.person_id = pm.security_person_id

      GROUP BY pm.security_person_id;

      /* =========================================================
         7. النتيجة النهائية
      ========================================================= */

      SELECT
        @Total AS total_count,

        p.*,

        ISNULL(inc.total_incidents, 0) AS total_incidents,

        ISNULL(per.total_permits, 0) AS total_permits,

        CASE
          WHEN inc.latest_incident_date IS NULL
            THEN per.latest_permit_date

          WHEN per.latest_permit_date IS NULL
            THEN inc.latest_incident_date

          WHEN inc.latest_incident_date >= per.latest_permit_date
            THEN inc.latest_incident_date

          ELSE per.latest_permit_date
        END AS record_date,

        inc.incidents_json,
        inc.incident_ids,
        inc.incident_branch,
        inc.stolen_goods,
        inc.stolen_goods_value,
        inc.incident_dates,
        inc.incident_notes,

        per.permits_json,
        per.permit_ids,
        per.permit_number,
        per.permit_company_name,
        per.permit_issue_dates,
        per.permit_branch,
        per.permit_notes

      FROM #PageRecords p

      LEFT JOIN #PageIncidents inc
        ON inc.security_person_id = p.person_id

      LEFT JOIN #PagePermits per
        ON per.security_person_id = p.person_id

      ORDER BY p.person_id DESC;

      /* =========================================================
         8. إرجاع العدد حتى لو الصفحة خارج النطاق
      ========================================================= */

      IF NOT EXISTS (SELECT 1 FROM #PageRecords)
      BEGIN
        SELECT @Total AS total_count;
      END
    `);

    /*
     * معالجة النتائج.
     * النتيجة الأولى تحتوي الأشخاص والعدد الإجمالي.
     * لو الصفحة خارج النطاق، يرجع صف واحد يحتوي total_count فقط.
     */

    const rows = result.recordset || [];

    const total = Number(rows[0]?.total_count || 0);

    const pageRecords = rows.filter(
      (item) =>
        item.person_id !== null &&
        item.person_id !== undefined,
    );

    const records = pageRecords.map((item) => {
      let incidents = [];
      let permits = [];

      try {
        incidents = item.incidents_json
          ? JSON.parse(item.incidents_json)
          : [];
      } catch {
        incidents = [];
      }

      try {
        permits = item.permits_json
          ? JSON.parse(item.permits_json)
          : [];
      } catch {
        permits = [];
      }

      const {
        incidents_json,
        permits_json,
        total_count,
        incident_count,
        permit_count,
        ...person
      } = item;

      return {
        ...person,
        area: clean(person.area),
        incidents,
        permits,
        total_incidents: incidents.length,
        total_permits: permits.length,
      };
    });

    const totalPages = Math.ceil(total / limit);

    return res.status(200).json({
      success: true,
      records,
      pagination: {
        page,
        limit,
        total,
        totalPages,
        hasNextPage: page < totalPages,
        hasPreviousPage: page > 1,
      },
    });
  } catch (error) {
    return sendServerError(res, error, "تحميل سجلات الأمن");
  }
}


/* -------------------------------------------------------------------------- */
/* GET /security/national-id/:nationalId                                      */
/* -------------------------------------------------------------------------- */

export async function getSecurityByNationalId(req, res) {
  try {
    const nationalId = clean(req.params.nationalId);

    if (!validNationalId(nationalId)) {
      return res.status(400).json({
        success: false,
        message: "الرقم القومي يجب أن يتكون من 14 رقمًا.",
      });
    }

    const pool = await retailPoolPromise;
    const request = pool.request();

    request.input("nationalId", sql.NVarChar(50), nationalId);

    const result = await request.query(`
      DECLARE @PersonId INT;

      SELECT TOP (1)
        @PersonId = p.id
      FROM dbo.security_persons p
      WHERE
        LTRIM(RTRIM(p.national_id_number)) = @nationalId
        AND ISNULL(p.is_deleted, 0) = 0
      ORDER BY
        CASE WHEN LTRIM(RTRIM(ISNULL(p.job, N''))) = N'عميل'
          THEN 0 ELSE 1 END,
        CASE WHEN NULLIF(LTRIM(RTRIM(ISNULL(p.job, N''))), N'') IS NOT NULL
          THEN 0 ELSE 1 END,
        p.id ASC;

      SELECT
        p.*,
        CASE
          WHEN LTRIM(RTRIM(ISNULL(p.job, N''))) = N'عميل'
            THEN N'25'
          ELSE p.file_type
        END AS customer_file_type,
        CASE
          WHEN REPLACE(REPLACE(REPLACE(REPLACE(
            ISNULL(p.notes, N''),
            N' ', N''), NCHAR(9), N''), NCHAR(10), N''), NCHAR(13), N'')
            LIKE N'%ممنوع%'
            THEN N'بلوك'
          WHEN REPLACE(REPLACE(REPLACE(REPLACE(
            ISNULL(p.notes, N''),
            N' ', N''), NCHAR(9), N''), NCHAR(10), N''), NCHAR(13), N'')
            LIKE N'%تمأخذجزاءبسبب%'
            THEN N'تحت المراجعة'
          WHEN REPLACE(REPLACE(REPLACE(REPLACE(
            ISNULL(p.notes, N''),
            N' ', N''), NCHAR(9), N''), NCHAR(10), N''), NCHAR(13), N'')
            LIKE N'%لامانع%'
            THEN N'سليم'
          ELSE COALESCE(
            NULLIF(LTRIM(RTRIM(p.security_situation)), N''),
            N'غير محدد'
          )
        END AS security_status
      FROM dbo.security_persons p
      WHERE p.id = @PersonId;

      SELECT
        i.id,
        i.security_person_id,
        i.branch,
        i.stolen_goods,
        i.stolen_goods_value,
        i.incident_date,
        i.notes,
        p.security_situation AS security_status,
        N'25' AS file_type,
        N'incident' AS record_type
      FROM dbo.security_incidents i
      INNER JOIN dbo.security_persons p
        ON p.id = i.security_person_id
      WHERE
        i.security_person_id = @PersonId
        AND ISNULL(p.is_deleted, 0) = 0
      ORDER BY i.id DESC;

      SELECT
        pm.id,
        pm.security_person_id,
        pm.permit_number,
        pm.company_name,
        pm.issue_date,
        pm.branch,
        pm.notes,
        p.security_situation AS security_status,
        N'مناديب/ منسقين' AS file_type,
        N'permit' AS record_type
      FROM dbo.security_permits pm
      INNER JOIN dbo.security_persons p
        ON p.id = pm.security_person_id
      WHERE
        pm.security_person_id = @PersonId
        AND ISNULL(p.is_deleted, 0) = 0
      ORDER BY pm.id DESC;
    `);

    const person = result.recordsets?.[0]?.[0];

    if (!person) {
      return res.status(404).json({
        success: false,
        message: "لا يوجد سجل نشط بهذا الرقم القومي.",
      });
    }

    if (clean(person.job) === "عميل") {
      person.file_type = "25";
    }

    return res.json({
      success: true,
      record: {
        ...person,
        area: clean(person.area),
        incidents: result.recordsets?.[1] || [],
        permits: result.recordsets?.[2] || [],
      },
    });
  } catch (error) {
    return sendServerError(res, error, "البحث عن السجل");
  }
}

/* -------------------------------------------------------------------------- */
/* POST /security                                                             */
/* -------------------------------------------------------------------------- */

export async function createSecurityRecord(req, res) {
  let transaction;

  try {
    const job = clean(req.body.job);

    let fileType = clean(req.body.file_type);

    if (job === "عميل") {
      fileType = "25";
    } else if (["مندوب", "مندوبة", "منسق", "منسقة"].includes(job)) {
      fileType = "مناديب/منسقين";
    }

    const body = {
      ...req.body,
      job,
      file_type: fileType,
    };

    const validationError = validateBody(body);

    if (validationError) {
      return res.status(400).json({
        success: false,
        message: validationError,
      });
    }

    const pool = await retailPoolPromise;

    transaction = new sql.Transaction(pool);

    await transaction.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);

    const nationalId = clean(body.national_id_number);
    const securityStatus = getSecurityStatus(body);

    const duplicate = await new sql.Request(transaction).input(
      "nationalId",
      sql.NVarChar(50),
      nationalId,
    ).query(`
        SELECT TOP 1
          id,
          is_deleted
        FROM dbo.security_persons WITH (UPDLOCK, HOLDLOCK)
        WHERE national_id_number = @nationalId;
      `);

    if (duplicate.recordset.length) {
      await rollbackSafely(transaction);
      transaction = null;

      return res.status(409).json({
        success: false,
        message: duplicate.recordset[0].is_deleted
          ? "هذا الرقم القومي مسجل في سجل محذوف. لا يمكن إضافته مرة أخرى."
          : "يوجد سجل مسجل بالفعل بهذا الرقم القومي.",
      });
    }

    /* ---------------------------- Insert Person --------------------------- */

    const personRequest = new sql.Request(transaction);

    bindPerson(personRequest, body);

    const personResult = await personRequest.query(`
      INSERT INTO dbo.security_persons (
        name,
        national_id_number,
        guarantor_national_id_number,
        birth_date,
        birth_place,
        job,
        company_id,
        company_display_name,
        advertising_company_id,
        advertising_company_name,
        branch,
        branch_name,
        governorate,
        area,
        file_type,
        security_situation,
        notes,
        is_deleted
      )
      OUTPUT INSERTED.id
      VALUES (
        @name,
        @nationalId,
        @guarantorNationalIdNumber,
        @birthDate,
        @birthPlace,
        @job,
        @companyId,
        @companyDisplayName,
        @advertisingCompanyId,
        @advertisingCompanyName,
        @branch,
        @branchName,
        @governorate,
        @area,
        @fileType,
        @securityStatus,
        @notes,
        0
      );
    `);

    const personId = personResult.recordset[0].id;

    /* --------------------------- Insert Incident -------------------------- */

    if (hasIncidentData(body)) {
      const incidentRequest = new sql.Request(transaction);

      bindIncident(incidentRequest, body);

      incidentRequest.input("personId", sql.Int, personId);

      await incidentRequest.query(`
        INSERT INTO dbo.security_incidents (
          security_person_id,
          branch,
          stolen_goods,
          stolen_goods_value,
          incident_date,
          notes
        )
        VALUES (
          @personId,
          @incidentBranch,
          @stolenGoods,
          @stolenGoodsValue,
          @incidentDate,
          @incidentNotes
        );
      `);
    }

    /* ---------------------------- Insert Permit --------------------------- */

    let generatedPermitNumber = null;

    if (hasPermitData(body)) {
      generatedPermitNumber = await resolvePermitNumber(transaction, body.permit_number);
      const permitRequest = new sql.Request(transaction);

      bindPermit(permitRequest, { ...body, permit_number: generatedPermitNumber });

      permitRequest.input("personId", sql.Int, personId);

      await permitRequest.query(`
        INSERT INTO dbo.security_permits (
          security_person_id,
          permit_number,
          company_name,
          issue_date,
          branch,
          notes
        )
        VALUES (
          @personId,
          @permitNumber,
          @permitCompanyName,
          @permitIssueDate,
          @permitBranch,
          @permitNotes
        );
      `);
    }

    /* -------------------------- Synchronize Status ------------------------ */

    const synchronization = await updateCoordinatorStatusInTransaction(
      transaction,
      nationalId,
      securityStatus,
      body.notes,
    );

    await transaction.commit();
    transaction = null;

    return res.status(201).json({
      success: true,
      message: "تمت إضافة السجل بنجاح.",
      id: personId,
      area: clean(body.area),
      guarantor_national_id_number: clean(body.guarantor_national_id_number),
      security_status: securityStatus,
      file_type: fileType,
      permit_number: generatedPermitNumber,
      synchronization,
    });
  } catch (error) {
    await rollbackSafely(transaction);

    if (error.statusCode) {
      return res.status(error.statusCode).json({ success: false, message: error.message });
    }

    if (error.number === 2601 || error.number === 2627) {
      return res.status(409).json({
        success: false,
        message: "الرقم القومي مسجل بالفعل.",
      });
    }

    return sendServerError(res, error, "إضافة السجل");
  }
}

/* -------------------------------------------------------------------------- */
/* PUT /security/national-id/:nationalId                                      */
/* -------------------------------------------------------------------------- */

export const updateSecurityRecord = async (req, res) => {
  const personId = Number(req.params.id);

  const newNationalId = clean(req.body?.national_id_number);

  if (!Number.isInteger(personId) || personId <= 0) {
    return res.status(400).json({
      success: false,
      message: "معرّف سجل الشخص غير صحيح.",
    });
  }

  if (!validNationalId(newNationalId)) {
    return res.status(400).json({
      success: false,
      message: "الرقم القومي الجديد يجب أن يتكون من 14 رقمًا.",
    });
  }

  const body = {
    ...req.body,
    national_id_number: newNationalId,
  };

  const validation = validatePersonBody(body, newNationalId);

  if (validation) {
    return res.status(400).json({
      success: false,
      message: validation,
    });
  }

  let transaction;

  try {
    const pool = await retailPoolPromise;

    transaction = new sql.Transaction(pool);

    await transaction.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);

    // البحث عن الشخص باستخدام المعرف الثابت.
    const existingResult = await new sql.Request(transaction)
      .input("personId", sql.Int, personId)
      .query(`
        SELECT TOP 1
          id,
          national_id_number,
          security_situation,
          guarantor_national_id_number,
          notes
        FROM dbo.security_persons WITH (UPDLOCK, HOLDLOCK)
        WHERE
          id = @personId
          AND ISNULL(is_deleted, 0) = 0;
      `);

    if (!existingResult.recordset.length) {
      await rollbackSafely(transaction);
      transaction = null;

      return res.status(404).json({
        success: false,
        message: "لم يتم العثور على سجل الشخص.",
      });
    }

    const existingPerson = existingResult.recordset[0];

    // الرقم القديم من قاعدة البيانات، وليس من الرابط.
    const oldNationalId = clean(existingPerson.national_id_number);

    // منع استخدام رقم قومي مسجل بالفعل لشخص آخر.
    const duplicateResult = await new sql.Request(transaction)
      .input("newNationalId", sql.NVarChar(50), newNationalId)
      .input("personId", sql.Int, personId)
      .query(`
        SELECT TOP 1
          id,
          is_deleted
        FROM dbo.security_persons WITH (UPDLOCK, HOLDLOCK)
        WHERE
          LTRIM(RTRIM(national_id_number)) = @newNationalId
          AND id <> @personId;
      `);

    if (duplicateResult.recordset.length) {
      await rollbackSafely(transaction);
      transaction = null;

      return res.status(409).json({
        success: false,
        message: duplicateResult.recordset[0].is_deleted
          ? "الرقم القومي الجديد مسجل في سجل محذوف، ولا يمكن استخدامه."
          : "الرقم القومي الجديد مسجل بالفعل لشخص آخر.",
      });
    }

    const oldStatus =
      clean(existingPerson.security_situation) || "غير محدد";

    const newStatus = getSecurityStatus(body);

    const updatedNotes =
      body.notes === undefined
        ? clean(existingPerson.notes)
        : clean(body.notes);

    const updateRequest = new sql.Request(transaction);

    bindPerson(updateRequest, {
      ...body,
      notes: updatedNotes,
    });

    updateRequest.input("personId", sql.Int, personId);

    await updateRequest.query(`
      UPDATE dbo.security_persons
      SET
        name = @name,
        national_id_number = @nationalId,
        guarantor_national_id_number = CASE
          WHEN @hasGuarantorNationalIdNumber = 1
            THEN @guarantorNationalIdNumber
          ELSE guarantor_national_id_number
        END,
        birth_date = @birthDate,
        birth_place = @birthPlace,
        job = @job,
        company_id = @companyId,
        company_display_name = @companyDisplayName,
        advertising_company_id = @advertisingCompanyId,
        advertising_company_name = @advertisingCompanyName,
        branch = @branch,
        branch_name = @branchName,
        governorate = @governorate,
        area = @area,
        file_type = @fileType,
        security_situation = @securityStatus,
        notes = @notes,
        updated_at = SYSDATETIME()
      WHERE
        id = @personId
        AND ISNULL(is_deleted, 0) = 0;
    `);

    let coordinatorSync = {};

    // تحديث الرقم القومي في سجلات المنسقين المرتبطة بالرقم القديم.
    if (oldNationalId !== newNationalId) {
      const coordinatorUpdate = await new sql.Request(transaction)
        .input("oldNationalId", sql.NVarChar(50), oldNationalId)
        .input("newNationalId", sql.NVarChar(50), newNationalId)
        .query(`
          DECLARE @CoordinatorRows INT = 0;
          DECLARE @TemporaryCoordinatorRows INT = 0;

          UPDATE dbo.coordinator
          SET national_id_number = @newNationalId
          WHERE LTRIM(RTRIM(national_id_number)) = @oldNationalId;

          SET @CoordinatorRows = @@ROWCOUNT;

          UPDATE dbo.temporary_coordinator
          SET national_id_number = @newNationalId
          WHERE
            LTRIM(RTRIM(national_id_number)) = @oldNationalId
            AND ISNULL(isdeleted, 0) = 0;

          SET @TemporaryCoordinatorRows = @@ROWCOUNT;

          SELECT
            @CoordinatorRows AS coordinator_rows,
            @TemporaryCoordinatorRows AS temporary_coordinator_rows;
        `);

      coordinatorSync = coordinatorUpdate.recordset?.[0] || {};
    }

    await saveStatusHistory(
      transaction,
      personId,
      oldStatus,
      newStatus,
      body.status_note ?? null,
      req.user?.id,
    );

    const synchronization = await updateCoordinatorStatusInTransaction(
      transaction,
      newNationalId,
      newStatus,
      body.status_note ?? null,
    );

    await transaction.commit();
    transaction = null;

    return res.status(200).json({
      success: true,
      message: "تم تحديث بيانات السجل الأمني بنجاح.",
      data: {
        id: personId,
        old_national_id_number: oldNationalId,
        national_id_number: newNationalId,
        guarantor_national_id_number:
          body.guarantor_national_id_number === undefined
            ? clean(existingPerson.guarantor_national_id_number)
            : clean(body.guarantor_national_id_number),
        area: clean(body.area),
        security_status: newStatus,
      },
      coordinator_sync: {
        coordinator_rows: Number(coordinatorSync?.coordinator_rows || 0),
        temporary_coordinator_rows: Number(
          coordinatorSync?.temporary_coordinator_rows || 0,
        ),
      },
      synchronization,
    });
  } catch (error) {
    await rollbackSafely(transaction);

    if (error.number === 2601 || error.number === 2627) {
      return res.status(409).json({
        success: false,
        message: "الرقم القومي الجديد مسجل بالفعل.",
      });
    }

    return sendServerError(res, error, "تحديث السجل الأمني");
  }
};


/* -------------------------------------------------------------------------- */
/* PUT /security/incidents/:incidentId                                        */
/* -------------------------------------------------------------------------- */

export async function updateSecurityIncident(req, res) {
  const incidentId = Number(req.params.incidentId);

  if (!Number.isSafeInteger(incidentId) || incidentId <= 0) {
    return res.status(400).json({
      success: false,
      message: "رقم الواقعة غير صحيح.",
    });
  }

  const amount = clean(req.body?.value_of_stolen_goods);
  const incidentDate = clean(req.body?.incident_date);

  if (
    amount !== null &&
    (!Number.isFinite(Number(amount)) || Number(amount) < 0)
  ) {
    return res.status(400).json({
      success: false,
      message: "قيمة البضاعة غير صحيحة.",
    });
  }

  if (incidentDate && !parseDate(incidentDate)) {
    return res.status(400).json({
      success: false,
      message: "تاريخ الواقعة غير صحيح.",
    });
  }

  let transaction;

  try {
    const pool = await retailPoolPromise;

    transaction = new sql.Transaction(pool);

    await transaction.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);

    const existing = await new sql.Request(transaction).input(
      "incidentId",
      sql.Int,
      incidentId,
    ).query(`
        SELECT
          i.id,
          i.security_person_id
        FROM dbo.security_incidents i WITH (UPDLOCK, HOLDLOCK)
        INNER JOIN dbo.security_persons p
          ON p.id = i.security_person_id
        WHERE
          i.id = @incidentId
          AND ISNULL(p.is_deleted, 0) = 0;
      `);

    if (!existing.recordset.length) {
      await rollbackSafely(transaction);
      transaction = null;

      return res.status(404).json({
        success: false,
        message: "الواقعة غير موجودة أو الشخص المرتبط بها معطل.",
      });
    }

    const personId = existing.recordset[0].security_person_id;

    const updateRequest = new sql.Request(transaction);

    bindIncident(updateRequest, {
      ...req.body,
      incident_notes: req.body?.incident_notes ?? req.body?.notes,
    });

    updateRequest.input("incidentId", sql.Int, incidentId);
    updateRequest.input("personId", sql.Int, personId);

    await updateRequest.query(`
      UPDATE dbo.security_incidents
      SET
        branch = @incidentBranch,
        stolen_goods = @stolenGoods,
        stolen_goods_value = @stolenGoodsValue,
        incident_date = @incidentDate,
        notes = @incidentNotes
      WHERE
        id = @incidentId
        AND security_person_id = @personId;
    `);

    await transaction.commit();
    transaction = null;

    return res.json({
      success: true,
      message: "تم تعديل الواقعة بنجاح.",
      incident_id: incidentId,
    });
  } catch (error) {
    await rollbackSafely(transaction);
    return sendServerError(res, error, "تحديث السجل الأمني");
  }
}

/* -------------------------------------------------------------------------- */
/* PUT /security/permits/:permitId                                            */
/* -------------------------------------------------------------------------- */

export async function updateSecurityPermit(req, res) {
  const permitId = Number(req.params.permitId);

  if (!Number.isSafeInteger(permitId) || permitId <= 0) {
    return res.status(400).json({
      success: false,
      message: "رقم التصريح غير صحيح.",
    });
  }

  const permitDate = clean(req.body?.permit_issue_date);

  if (permitDate && !parseDate(permitDate)) {
    return res.status(400).json({
      success: false,
      message: "تاريخ إصدار التصريح غير صحيح.",
    });
  }

  let transaction;

  try {
    const pool = await retailPoolPromise;

    transaction = new sql.Transaction(pool);

    await transaction.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);

    const existing = await new sql.Request(transaction).input(
      "permitId",
      sql.Int,
      permitId,
    ).query(`
        SELECT
          pm.id,
          pm.security_person_id,
          pm.permit_number
        FROM dbo.security_permits pm WITH (UPDLOCK, HOLDLOCK)
        INNER JOIN dbo.security_persons p
          ON p.id = pm.security_person_id
        WHERE
          pm.id = @permitId
          AND ISNULL(p.is_deleted, 0) = 0;
      `);

    if (!existing.recordset.length) {
      await rollbackSafely(transaction);
      transaction = null;

      return res.status(404).json({
        success: false,
        message: "التصريح غير موجود أو الشخص المرتبط به معطل.",
      });
    }

    const personId = existing.recordset[0].security_person_id;

    const updatedPermitNumber = await resolvePermitNumber(
      transaction,
      req.body?.permit_number ?? existing.recordset[0].permit_number,
      permitId,
    );

    const updateRequest = new sql.Request(transaction);

    bindPermit(updateRequest, {
      ...req.body,
      permit_number: updatedPermitNumber,
      permit_notes: req.body?.permit_notes ?? req.body?.notes,
    });

    updateRequest.input("permitId", sql.Int, permitId);
    updateRequest.input("personId", sql.Int, personId);

    await updateRequest.query(`
      UPDATE dbo.security_permits
      SET
        permit_number = @permitNumber,
        company_name = @permitCompanyName,
        issue_date = @permitIssueDate,
        branch = @permitBranch,
        notes = @permitNotes
      WHERE
        id = @permitId
        AND security_person_id = @personId;
    `);

    await transaction.commit();
    transaction = null;

    return res.json({
      success: true,
      message: "تم تعديل التصريح بنجاح.",
      permit_id: permitId,
    });
  } catch (error) {
    await rollbackSafely(transaction);
    if (error.statusCode) {
      return res.status(error.statusCode).json({ success: false, message: error.message });
    }
    return sendServerError(res, error, "تعديل التصريح");
  }
}

/* -------------------------------------------------------------------------- */
/* POST /security/:personId/incidents                                         */
/* -------------------------------------------------------------------------- */

export async function createSecurityIncident(req, res) {
  const personId = Number(req.params.personId);

  if (!Number.isSafeInteger(personId) || personId <= 0) {
    return res.status(400).json({
      success: false,
      message: "معرّف الشخص غير صحيح.",
    });
  }

  const body = {
    ...req.body,
    incident_notes: req.body?.incident_notes ?? req.body?.notes,
  };

  const amount = clean(body.value_of_stolen_goods);
  const incidentDate = clean(body.incident_date);

  if (!hasIncidentData(body)) {
    return res.status(400).json({
      success: false,
      message: "أدخل بيانات الواقعة أولاً.",
    });
  }

  if (
    amount !== null &&
    (!Number.isFinite(Number(amount)) || Number(amount) < 0)
  ) {
    return res.status(400).json({
      success: false,
      message: "قيمة البضاعة غير صحيحة.",
    });
  }

  if (!incidentDate || !parseDate(incidentDate)) {
    return res.status(400).json({
      success: false,
      message: "تاريخ الواقعة غير صحيح.",
    });
  }

  let transaction;

  try {
    const pool = await retailPoolPromise;

    transaction = new sql.Transaction(pool);
    await transaction.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);

    const personResult = await new sql.Request(transaction)
      .input("personId", sql.Int, personId)
      .query(`
        SELECT id, national_id_number
        FROM dbo.security_persons WITH (UPDLOCK, HOLDLOCK)
        WHERE id = @personId
          AND ISNULL(is_deleted, 0) = 0;
      `);

    if (!personResult.recordset.length) {
      await rollbackSafely(transaction);
      transaction = null;

      return res.status(404).json({
        success: false,
        message: "الشخص غير موجود أو تم تعطيله.",
      });
    }

    const incidentRequest = new sql.Request(transaction);

    bindIncident(incidentRequest, body);
    incidentRequest.input("personId", sql.Int, personId);

    const result = await incidentRequest.query(`
      INSERT INTO dbo.security_incidents (
        security_person_id,
        branch,
        stolen_goods,
        stolen_goods_value,
        incident_date,
        notes
      )
      OUTPUT INSERTED.id
      VALUES (
        @personId,
        @incidentBranch,
        @stolenGoods,
        @stolenGoodsValue,
        @incidentDate,
        @incidentNotes
      );
    `);

    await transaction.commit();
    transaction = null;

    return res.status(201).json({
      success: true,
      message: "تمت إضافة الواقعة بنجاح.",
      incident_id: result.recordset[0].id,
      person_id: personId,
    });
  } catch (error) {
    await rollbackSafely(transaction);
    return sendServerError(res, error, "إضافة الواقعة");
  }
}

/* -------------------------------------------------------------------------- */
/* POST /security/:personId/permits                                           */
/* -------------------------------------------------------------------------- */

export async function createSecurityPermit(req, res) {
  const personId = Number(req.params.personId);

  if (!Number.isSafeInteger(personId) || personId <= 0) {
    return res.status(400).json({
      success: false,
      message: "معرّف الشخص غير صحيح.",
    });
  }

  const body = {
    ...req.body,
    permit_notes: req.body?.permit_notes ?? req.body?.notes,
  };

  const permitDate = clean(body.permit_issue_date);

  if (!hasPermitData(body)) {
    return res.status(400).json({
      success: false,
      message: "أدخل بيانات التصريح أولاً.",
    });
  }

  if (!permitDate || !parseDate(permitDate)) {
    return res.status(400).json({
      success: false,
      message: "تاريخ إصدار التصريح غير صحيح.",
    });
  }

  let transaction;

  try {
    const pool = await retailPoolPromise;

    transaction = new sql.Transaction(pool);
    await transaction.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);

    const personResult = await new sql.Request(transaction)
      .input("personId", sql.Int, personId)
      .query(`
        SELECT id
        FROM dbo.security_persons WITH (UPDLOCK, HOLDLOCK)
        WHERE id = @personId
          AND ISNULL(is_deleted, 0) = 0;
      `);

    if (!personResult.recordset.length) {
      await rollbackSafely(transaction);
      transaction = null;

      return res.status(404).json({
        success: false,
        message: "الشخص غير موجود أو تم تعطيله.",
      });
    }

    const generatedPermitNumber = await resolvePermitNumber(transaction, body.permit_number);
    const permitRequest = new sql.Request(transaction);

    bindPermit(permitRequest, { ...body, permit_number: generatedPermitNumber });
    permitRequest.input("personId", sql.Int, personId);

    const result = await permitRequest.query(`
      INSERT INTO dbo.security_permits (
        security_person_id,
        permit_number,
        company_name,
        issue_date,
        branch,
        notes
      )
      OUTPUT INSERTED.id
      VALUES (
        @personId,
        @permitNumber,
        @permitCompanyName,
        @permitIssueDate,
        @permitBranch,
        @permitNotes
      );
    `);

    await transaction.commit();
    transaction = null;

    return res.status(201).json({
      success: true,
      message: "تمت إضافة التصريح بنجاح.",
      permit_id: result.recordset[0].id,
      permit_number: generatedPermitNumber,
      person_id: personId,
    });
  } catch (error) {
    await rollbackSafely(transaction);
    if (error.statusCode) {
      return res.status(error.statusCode).json({ success: false, message: error.message });
    }
    return sendServerError(res, error, "إضافة التصريح");
  }
}

/* -------------------------------------------------------------------------- */
/* DELETE /security/national-id/:nationalId                                   */
/* -------------------------------------------------------------------------- */

export async function deleteSecurityRecord(req, res) {
  const nationalId = clean(req.params.nationalId);

  if (!validNationalId(nationalId)) {
    return res.status(400).json({
      success: false,
      message: "الرقم القومي يجب أن يتكون من 14 رقمًا.",
    });
  }

  let transaction;

  try {
    const pool = await retailPoolPromise;

    transaction = new sql.Transaction(pool);

    await transaction.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);

    const findResult = await new sql.Request(transaction).input(
      "nationalId",
      sql.NVarChar(50),
      nationalId,
    ).query(`
        SELECT TOP 1
          id,
          name,
          national_id_number
        FROM dbo.security_persons WITH (UPDLOCK, HOLDLOCK)
        WHERE
          national_id_number = @nationalId
          AND ISNULL(is_deleted, 0) = 0;
      `);

    if (!findResult.recordset.length) {
      await rollbackSafely(transaction);
      transaction = null;

      return res.status(404).json({
        success: false,
        message: "السجل غير موجود أو سبق حذفه.",
      });
    }

    const person = findResult.recordset[0];

    await new sql.Request(transaction).input("personId", sql.Int, person.id)
      .query(`
        UPDATE dbo.security_persons
        SET
          is_deleted = 1,
          updated_at = SYSDATETIME()
        WHERE
          id = @personId
          AND ISNULL(is_deleted, 0) = 0;
      `);

    await transaction.commit();
    transaction = null;

    return res.json({
      success: true,
      message: "تم حذف السجل بنجاح.",
      deleted: {
        id: person.id,
        name: person.name,
        national_id_number: person.national_id_number,
      },
    });
  } catch (error) {
    await rollbackSafely(transaction);

    return sendServerError(res, error, "حذف السجل");
  }
}

/* -------------------------------------------------------------------------- */
/* GET /security/check-national-id/:nationalId                                */
/* -------------------------------------------------------------------------- */

export const checkSecurityNationalId = async (req, res) => {
  try {
    const nationalId = clean(req.params.nationalId);

    if (!validNationalId(nationalId)) {
      return res.status(400).json({
        success: false,
        message: "الرقم القومي يجب أن يتكون من 14 رقمًا.",
      });
    }

    const pool = await retailPoolPromise;

    const result = await pool
      .request()
      .input("nationalId", sql.NVarChar(50), nationalId).query(`
        SELECT TOP 1
          id,
          national_id_number,
          security_situation,
          notes
        FROM dbo.security_persons
        WHERE
          LTRIM(RTRIM(national_id_number)) = @nationalId
          AND ISNULL(is_deleted, 0) = 0
        ORDER BY id DESC;
      `);

    const record = result.recordset[0] || null;

    // الرقم جديد تمامًا: حالته سليم.
    if (!record) {
      return res.json({
        success: true,
        exists: false,
        blocked: false,
        security_status: "سليم",
        notes: "",
      });
    }

    // الشخص موجود: نحافظ على حالته الفعلية.
    const securityStatus =
      getSecurityStatusFromNotes(record.notes, record.security_situation) ||
      "غير محدد";

    return res.json({
      success: true,
      exists: true,
      blocked: securityStatus === "بلوك",
      security_status: securityStatus,
      notes: record.notes || "",
    });
  } catch (error) {
    console.error("Check security national ID error:", error);

    return res.status(500).json({
      success: false,
      message: "حدث خطأ أثناء التحقق من الرقم القومي.",
    });
  }
};

/* -------------------------------------------------------------------------- */
/* GET /security/dashboard/stats                                              */
/* Security Dashboard Statistics                                              */
/* -------------------------------------------------------------------------- */

export async function getSecurityDashboardStats(req, res) {
  try {
    const pool = await retailPoolPromise;

    const result = await pool.request().query(`
      ;WITH PersonStats AS (
        SELECT
          COUNT_BIG(1) AS totalPersons,
          SUM(CASE
            WHEN LTRIM(RTRIM(ISNULL(security_situation, N''))) = N'سليم'
            THEN CONVERT(BIGINT, 1) ELSE CONVERT(BIGINT, 0)
          END) AS safePersons,
          SUM(CASE
            WHEN LTRIM(RTRIM(ISNULL(security_situation, N''))) = N'تحت المراجعة'
            THEN CONVERT(BIGINT, 1) ELSE CONVERT(BIGINT, 0)
          END) AS underReviewPersons,
          SUM(CASE
            WHEN LTRIM(RTRIM(ISNULL(security_situation, N'')))
              IN (N'مرفوض', N'غير سليم', N'محظور', N'بلوك')
            THEN CONVERT(BIGINT, 1) ELSE CONVERT(BIGINT, 0)
          END) AS blockedPersons,
          SUM(CASE
            WHEN LTRIM(RTRIM(ISNULL(security_situation, N'')))
              NOT IN (
                N'سليم', N'تحت المراجعة', N'مرفوض',
                N'غير سليم', N'محظور', N'بلوك'
              )
            THEN CONVERT(BIGINT, 1) ELSE CONVERT(BIGINT, 0)
          END) AS unspecifiedPersons
        FROM dbo.security_persons
        WHERE ISNULL(is_deleted, 0) = 0
      ),
      IncidentStats AS (
        SELECT
          COUNT_BIG(1) AS totalIncidents,
          COUNT(DISTINCT i.security_person_id) AS affectedPersons,
          COALESCE(SUM(TRY_CONVERT(DECIMAL(18, 2), i.stolen_goods_value)), 0) AS stolenGoodsValue
        FROM dbo.security_incidents i
        INNER JOIN dbo.security_persons p ON p.id = i.security_person_id
        WHERE ISNULL(p.is_deleted, 0) = 0
      ),
      PermitStats AS (
        SELECT COUNT_BIG(1) AS totalPermits
        FROM dbo.security_permits pm
        INNER JOIN dbo.security_persons p ON p.id = pm.security_person_id
        WHERE ISNULL(p.is_deleted, 0) = 0
      ),
      HistoryStats AS (
        SELECT COUNT_BIG(1) AS totalStatusChanges
        FROM dbo.security_status_history h
        INNER JOIN dbo.security_persons p ON p.id = h.security_person_id
        WHERE ISNULL(p.is_deleted, 0) = 0
      )
      SELECT
        ps.totalPersons,
        ps.safePersons,
        ps.underReviewPersons,
        ps.blockedPersons,
        ps.unspecifiedPersons,
        ins.totalIncidents,
        ins.affectedPersons,
        ins.stolenGoodsValue,
        prs.totalPermits,
        hs.totalStatusChanges
      FROM PersonStats ps
      CROSS JOIN IncidentStats ins
      CROSS JOIN PermitStats prs
      CROSS JOIN HistoryStats hs;
    `);

    const row = result.recordset[0];
    const toNumber = (value) => Number(value ?? 0);

    return res.status(200).json({
      success: true,
      message: "تم تحميل إحصائيات لوحة الأمن بنجاح.",
      stats: {
        persons: {
          total: toNumber(row.totalPersons),
          safe: toNumber(row.safePersons),
          underReview: toNumber(row.underReviewPersons),
          blocked: toNumber(row.blockedPersons),
          unspecified: toNumber(row.unspecifiedPersons),
        },
        incidents: {
          total: toNumber(row.totalIncidents),
          affectedPersons: toNumber(row.affectedPersons),
          stolenGoodsValue: toNumber(row.stolenGoodsValue),
        },
        permits: {
          total: toNumber(row.totalPermits),
        },
        statusHistory: {
          total: toNumber(row.totalStatusChanges),
        },
      },
    });
  } catch (error) {
    return sendServerError(res, error, "تحميل إحصائيات لوحة الأمن");
  }
}
