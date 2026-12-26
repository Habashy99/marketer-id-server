import { retailPoolPromise, sql } from "../config/db.js";
import XlsxPopulate from "xlsx-populate";

const DAYS = [
  ["saturday", "السبت"],
  ["sunday", "الأحد"],
  ["monday", "الاثنين"],
  ["tuesday", "الثلاثاء"],
  ["wednesday", "الأربعاء"],
  ["thursday", "الخميس"],
  ["friday", "الجمعة"],
];

const ok = (res, data, message = "تمت العملية بنجاح") =>
  res.json({ success: true, message, data });

const fail = (res, error, status = 500) => {
  console.error("[CompanySchedules]", error);

  return res.status(status).json({
    success: false,
    message: status === 500 ? "حدث خطأ أثناء تنفيذ العملية" : error.message,
  });
};

async function getPool() {
  return retailPoolPromise;
}

/* -------------------------------------------------------------------------- */
/* Date validation                                                            */
/* -------------------------------------------------------------------------- */

function validateStartDate(value) {
  const dateString = String(value ?? "").trim();

  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateString)) {
    throw Object.assign(new Error("تاريخ بداية التصميم مطلوب وبصيغة صحيحة"), {
      status: 400,
    });
  }

  const [year, month, day] = dateString.split("-").map(Number);

  const date = new Date(Date.UTC(year, month - 1, day));

  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    throw Object.assign(new Error("تاريخ بداية التصميم غير صحيح"), {
      status: 400,
    });
  }

  // JavaScript: Sunday = 0, Saturday = 6
  if (date.getUTCDay() !== 6) {
    throw Object.assign(
      new Error("يجب أن يكون تاريخ بداية التصميم يوم السبت"),
      { status: 400 },
    );
  }

  return date;
}

/* -------------------------------------------------------------------------- */
/* Load design                                                                */
/* -------------------------------------------------------------------------- */

async function loadDesign(pool, id) {
  const head = await pool.request().input("id", sql.Int, id).query(`
      SELECT
        Id AS id,
        Name AS name,
        Notes AS notes,
        StartDate AS startDate,
        CreatedAt AS createdAt,
        UpdatedAt AS updatedAt
      FROM dbo.CompanyScheduleDesigns
      WHERE Id = @id;
    `);

  if (!head.recordset.length) return null;

  const departments = await pool.request().input("id", sql.Int, id).query(`
      SELECT
        d.Id AS id,
        d.Name AS name,
        d.Icon AS icon,
        dd.SortOrder AS sortOrder
      FROM dbo.CompanyScheduleDesignDepartments dd
      INNER JOIN dbo.CompanyScheduleDepartments d
        ON d.Id = dd.DepartmentId
      WHERE dd.DesignId = @id
        AND d.IsActive = 1
      ORDER BY dd.SortOrder, d.SortOrder, d.Name;
    `);

  const entries = await pool.request().input("id", sql.Int, id).query(`
      SELECT
        Id AS id,
        DepartmentId AS departmentId,
        DayCode AS day,
        SupplierId AS supplierId,
        SupplierName AS supplierName,
        SortOrder AS sortOrder
      FROM dbo.CompanyScheduleDesignEntries
      WHERE DesignId = @id
      ORDER BY DepartmentId, DayCode, SortOrder, Id;
    `);

  return {
    ...head.recordset[0],
    departments: departments.recordset,
    entries: entries.recordset,
  };
}

/* -------------------------------------------------------------------------- */
/* Departments                                                                */
/* -------------------------------------------------------------------------- */

export async function listDepartments(req, res) {
  try {
    const pool = await getPool();

    const result = await pool.request().query(`
      SELECT
        Id AS id,
        Name AS name,
        Icon AS icon,
        SortOrder AS sortOrder,
        IsActive AS isActive
      FROM dbo.CompanyScheduleDepartments
      ORDER BY SortOrder, Name;
    `);

    return ok(res, result.recordset);
  } catch (e) {
    return fail(res, e);
  }
}

export async function createDepartment(req, res) {
  try {
    const name = String(req.body?.name || "").trim();
    const icon = String(req.body?.icon || "").trim() || null;

    if (!name) {
      return fail(res, new Error("اسم القسم مطلوب"), 400);
    }

    const pool = await getPool();

    const result = await pool
      .request()
      .input("name", sql.NVarChar(150), name)
      .input("icon", sql.NVarChar(20), icon)
      .input("sortOrder", sql.Int, Number(req.body?.sortOrder) || 0).query(`
        IF EXISTS (
          SELECT 1
          FROM dbo.CompanyScheduleDepartments
          WHERE Name = @name
        )
          THROW 50001, 'اسم القسم مستخدم بالفعل', 1;

        INSERT dbo.CompanyScheduleDepartments
          (Name, Icon, SortOrder)
        OUTPUT
          INSERTED.Id AS id,
          INSERTED.Name AS name,
          INSERTED.Icon AS icon,
          INSERTED.SortOrder AS sortOrder,
          INSERTED.IsActive AS isActive
        VALUES
          (@name, @icon, @sortOrder);
      `);

    return ok(res, result.recordset[0], "تمت إضافة القسم");
  } catch (e) {
    return fail(res, e, e.number === 50001 ? 400 : 500);
  }
}

export async function updateDepartment(req, res) {
  try {
    const id = Number(req.params.id);
    const name = String(req.body?.name || "").trim();

    if (!Number.isInteger(id) || id <= 0 || !name) {
      return fail(res, new Error("بيانات القسم غير صحيحة"), 400);
    }

    const pool = await getPool();

    const result = await pool
      .request()
      .input("id", sql.Int, id)
      .input("name", sql.NVarChar(150), name)
      .input(
        "icon",
        sql.NVarChar(20),
        String(req.body?.icon || "").trim() || null,
      )
      .input("sortOrder", sql.Int, Number(req.body?.sortOrder) || 0)
      .input("isActive", sql.Bit, req.body?.isActive === false ? 0 : 1).query(`
        UPDATE dbo.CompanyScheduleDepartments
        SET
          Name = @name,
          Icon = @icon,
          SortOrder = @sortOrder,
          IsActive = @isActive,
          UpdatedAt = SYSDATETIME()
        WHERE Id = @id;

        SELECT @@ROWCOUNT AS affected;
      `);

    if (!result.recordset[0]?.affected) {
      return fail(res, new Error("القسم غير موجود"), 404);
    }

    return ok(res, { id }, "تم تحديث القسم");
  } catch (e) {
    return fail(res, e);
  }
}

export async function deleteDepartment(req, res) {
  try {
    const id = Number(req.params.id);

    if (!Number.isInteger(id) || id <= 0) {
      return fail(res, new Error("رقم القسم غير صحيح"), 400);
    }

    const pool = await getPool();

    const used = await pool.request().input("id", sql.Int, id).query(`
        SELECT
          (
            SELECT COUNT(*)
            FROM dbo.CompanyScheduleDesignDepartments
            WHERE DepartmentId = @id
          ) +
          (
            SELECT COUNT(*)
            FROM dbo.CompanyScheduleDesignEntries
            WHERE DepartmentId = @id
          ) AS total;
      `);

    if (used.recordset[0].total > 0) {
      return fail(
        res,
        new Error(
          "لا يمكن حذف القسم لأنه مستخدم في تصميم. يمكنك تعطيله بدلًا من حذفه.",
        ),
        409,
      );
    }

    await pool.request().input("id", sql.Int, id).query(`
        DELETE dbo.CompanyScheduleDepartments
        WHERE Id = @id;
      `);

    return ok(res, { id }, "تم حذف القسم");
  } catch (e) {
    return fail(res, e);
  }
}

/* -------------------------------------------------------------------------- */
/* Designs list                                                               */
/* -------------------------------------------------------------------------- */

export async function listDesigns(req, res) {
  try {
    const pool = await getPool();

    const result = await pool.request().query(`
      SELECT
        d.Id AS id,
        d.Name AS name,
        d.Notes AS notes,
        d.StartDate AS startDate,
        d.CreatedAt AS createdAt,
        d.UpdatedAt AS updatedAt,

        (
          SELECT COUNT(*)
          FROM dbo.CompanyScheduleDesignDepartments x
          WHERE x.DesignId = d.Id
        ) AS departmentCount,

        (
          SELECT COUNT(*)
          FROM dbo.CompanyScheduleDesignEntries x
          WHERE x.DesignId = d.Id
        ) AS companyCount

      FROM dbo.CompanyScheduleDesigns d
      ORDER BY d.UpdatedAt DESC, d.Id DESC;
    `);

    return ok(res, result.recordset);
  } catch (e) {
    return fail(res, e);
  }
}

/* -------------------------------------------------------------------------- */
/* Get design                                                                 */
/* -------------------------------------------------------------------------- */

export async function getDesign(req, res) {
  try {
    const id = Number(req.params.id);

    if (!Number.isInteger(id) || id <= 0) {
      return fail(res, new Error("رقم التصميم غير صحيح"), 400);
    }

    const pool = await getPool();
    const design = await loadDesign(pool, id);

    if (!design) {
      return fail(res, new Error("التصميم غير موجود"), 404);
    }

    return ok(res, design);
  } catch (e) {
    return fail(res, e);
  }
}

/* -------------------------------------------------------------------------- */
/* Create / Update design                                                     */
/* -------------------------------------------------------------------------- */

export async function createDesign(req, res) {
  return saveDesign(req, res, false);
}

export async function updateDesign(req, res) {
  return saveDesign(req, res, true);
}

async function saveDesign(req, res, isUpdate) {
  const id = Number(req.params.id);

  try {
    const name = String(req.body?.name || "").trim();
    const notes = String(req.body?.notes || "").trim() || null;

    const departments = Array.isArray(req.body?.departments)
      ? req.body.departments
      : [];

    const entries = Array.isArray(req.body?.entries) ? req.body.entries : [];

    if (!name) {
      return fail(res, new Error("اسم التصميم مطلوب"), 400);
    }

    if (!departments.length) {
      return fail(res, new Error("اختر قسمًا واحدًا على الأقل"), 400);
    }

    if (isUpdate && (!Number.isInteger(id) || id <= 0)) {
      return fail(res, new Error("رقم التصميم غير صحيح"), 400);
    }

    // Validate and retain the weekly recurrence start date.
    const startDate = validateStartDate(req.body?.startDate);

    const departmentIds = [...new Set(departments.map(Number))];

    if (departmentIds.some((x) => !Number.isInteger(x) || x <= 0)) {
      return fail(res, new Error("قائمة الأقسام غير صحيحة"), 400);
    }

    for (const entry of entries) {
      if (
        !departmentIds.includes(Number(entry.departmentId)) ||
        !DAYS.some(([code]) => code === entry.day) ||
        !String(entry.supplierId ?? "").trim() ||
        !String(entry.supplierName ?? "").trim()
      ) {
        return fail(res, new Error("يوجد موعد أو شركة ببيانات غير صحيحة"), 400);
      }
    }

    const pool = await getPool();
    const tx = new sql.Transaction(pool);

    await tx.begin();

    try {
      let designId = id;

      if (isUpdate) {
        const updated = await new sql.Request(tx)
          .input("id", sql.Int, id)
          .input("name", sql.NVarChar(200), name)
          .input("notes", sql.NVarChar(1000), notes)
          .input("startDate", sql.Date, startDate).query(`
            UPDATE dbo.CompanyScheduleDesigns
            SET
              Name = @name,
              Notes = @notes,
              StartDate = @startDate,
              UpdatedAt = SYSDATETIME()
            WHERE Id = @id;

            SELECT @@ROWCOUNT AS affected;
          `);

        if (!updated.recordset[0]?.affected) {
          throw Object.assign(new Error("التصميم غير موجود"), { status: 404 });
        }

        await new sql.Request(tx).input("id", sql.Int, id).query(`
            DELETE dbo.CompanyScheduleDesignEntries
            WHERE DesignId = @id;

            DELETE dbo.CompanyScheduleDesignDepartments
            WHERE DesignId = @id;
          `);
      } else {
        const inserted = await new sql.Request(tx)
          .input("name", sql.NVarChar(200), name)
          .input("notes", sql.NVarChar(1000), notes)
          .input("startDate", sql.Date, startDate)
          .input(
            "createdBy",
            sql.NVarChar(100),
            req.user?.code ? String(req.user.code) : null,
          ).query(`
            INSERT dbo.CompanyScheduleDesigns
              (Name, Notes, StartDate, CreatedBy)
            OUTPUT INSERTED.Id AS id
            VALUES
              (@name, @notes, @startDate, @createdBy);
          `);

        designId = inserted.recordset[0].id;
      }

      // Save selected departments.
      for (let i = 0; i < departmentIds.length; i++) {
        await new sql.Request(tx)
          .input("designId", sql.Int, designId)
          .input("departmentId", sql.Int, departmentIds[i])
          .input("sortOrder", sql.Int, i).query(`
            INSERT dbo.CompanyScheduleDesignDepartments
              (DesignId, DepartmentId, SortOrder)
            VALUES
              (@designId, @departmentId, @sortOrder);
          `);
      }

      // Save weekly company entries.
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];

        await new sql.Request(tx)
          .input("designId", sql.Int, designId)
          .input("departmentId", sql.Int, Number(entry.departmentId))
          .input("day", sql.NVarChar(20), entry.day)
          .input("supplierId", sql.NVarChar(100), String(entry.supplierId))
          .input("supplierName", sql.NVarChar(250), String(entry.supplierName))
          .input("sortOrder", sql.Int, Number(entry.sortOrder) || i).query(`
            INSERT dbo.CompanyScheduleDesignEntries
              (
                DesignId,
                DepartmentId,
                DayCode,
                SupplierId,
                SupplierName,
                SortOrder
              )
            VALUES
              (
                @designId,
                @departmentId,
                @day,
                @supplierId,
                @supplierName,
                @sortOrder
              );
          `);
      }

      await tx.commit();

      const saved = await loadDesign(pool, designId);

      return ok(res, saved, isUpdate ? "تم تحديث التصميم" : "تم إنشاء التصميم");
    } catch (e) {
      try {
        await tx.rollback();
      } catch {}

      throw e;
    }
  } catch (e) {
    return fail(res, e, e.status || 500);
  }
}

/* -------------------------------------------------------------------------- */
/* Delete design                                                              */
/* -------------------------------------------------------------------------- */

export async function deleteDesign(req, res) {
  try {
    const id = Number(req.params.id);

    if (!Number.isInteger(id) || id <= 0) {
      return fail(res, new Error("رقم التصميم غير صحيح"), 400);
    }

    const pool = await getPool();

    const result = await pool.request().input("id", sql.Int, id).query(`
        DELETE dbo.CompanyScheduleDesigns
        WHERE Id = @id;

        SELECT @@ROWCOUNT AS affected;
      `);

    if (!result.recordset[0]?.affected) {
      return fail(res, new Error("التصميم غير موجود"), 404);
    }

    return ok(res, { id }, "تم حذف التصميم");
  } catch (e) {
    return fail(res, e);
  }
}

/* -------------------------------------------------------------------------- */
/* Export selected design                                                     */
/* -------------------------------------------------------------------------- */

export async function exportDesignExcel(req, res) {
  try {
    const id = Number(req.params.id);

    if (!Number.isInteger(id) || id <= 0) {
      return fail(res, new Error("رقم التصميم غير صحيح"), 400);
    }

    const pool = await getPool();
    const design = await loadDesign(pool, id);

    if (!design) {
      return fail(res, new Error("التصميم غير موجود"), 404);
    }

    const workbook = await XlsxPopulate.fromBlankAsync();
    const sheet = workbook.sheet(0).name("جدول الشركات");

    sheet.rightToLeft(true);

    // -----------------------------------------------------------------------
    // إعداد الأعمدة
    // -----------------------------------------------------------------------

    for (let col = 1; col <= 7; col++) {
      sheet.column(col).width(29);
    }

    // -----------------------------------------------------------------------
    // الألوان
    // -----------------------------------------------------------------------

    const colors = {
      title: "17365D",
      subtitle: "DCE6F1",
      department: "1F4E78",
      header: "4472C4",
      headerText: "FFFFFF",
      alternate: "F3F6FA",
      white: "FFFFFF",
      border: "D5DDE8",
      empty: "F8FAFC",
    };

    // -----------------------------------------------------------------------
    // العنوان الرئيسي
    // -----------------------------------------------------------------------

    sheet.range("A1:G1").merged(true);

    sheet.cell("A1").value(design.name);

    sheet.cell("A1").style({
      bold: true,
      fontSize: 20,
      fontColor: colors.white,
      fill: colors.title,
      horizontalAlignment: "center",
      verticalAlignment: "center",
      wrapText: true,
    });

    sheet.row(1).height(42);

    // -----------------------------------------------------------------------
    // تاريخ بداية التكرار
    // -----------------------------------------------------------------------

    const formatDateValue = (value) => {
      if (!value) return "";

      const date = new Date(value);

      if (Number.isNaN(date.getTime())) {
        return String(value);
      }

      return [
        date.getUTCFullYear(),
        String(date.getUTCMonth() + 1).padStart(2, "0"),
        String(date.getUTCDate()).padStart(2, "0"),
      ].join("-");
    };

    sheet.range("A2:G2").merged(true);

    sheet
      .cell("A2")
      .value(`تاريخ بداية التكرار: ${formatDateValue(design.startDate)}`);

    sheet.cell("A2").style({
      bold: true,
      fontSize: 12,
      fontColor: "244061",
      fill: colors.subtitle,
      horizontalAlignment: "center",
      verticalAlignment: "center",
    });

    sheet.row(2).height(28);

    // مسافة بعد العنوان
    sheet.row(3).height(12);

    // -----------------------------------------------------------------------
    // ترتيب أيام الأسبوع
    // -----------------------------------------------------------------------

    const dayLabels = DAYS.map(([, label]) => label);

    let currentRow = 4;

    // -----------------------------------------------------------------------
    // الأقسام
    // -----------------------------------------------------------------------

    for (
      let departmentIndex = 0;
      departmentIndex < design.departments.length;
      departmentIndex++
    ) {
      const department = design.departments[departmentIndex];

      // عنوان القسم
      sheet.range(currentRow, 1, currentRow, 7).merged(true);

      sheet
        .cell(currentRow, 1)
        .value(`${department.icon || ""} ${department.name}`.trim());

      sheet.cell(currentRow, 1).style({
        bold: true,
        fontSize: 15,
        fontColor: colors.white,
        fill: colors.department,
        horizontalAlignment: "center",
        verticalAlignment: "center",
      });

      sheet.row(currentRow).height(34);

      currentRow++;

      // ---------------------------------------------------------------------
      // رؤوس الأيام السبعة - بدون عمود الشركة
      // ---------------------------------------------------------------------

      dayLabels.forEach((label, index) => {
        sheet.cell(currentRow, index + 1).value(label);
      });

      sheet.range(currentRow, 1, currentRow, 7).style({
        bold: true,
        fontSize: 12,
        fontColor: colors.headerText,
        fill: colors.header,
        horizontalAlignment: "center",
        verticalAlignment: "center",
        wrapText: true,
      });

      sheet.row(currentRow).height(30);

      currentRow++;

      // ---------------------------------------------------------------------
      // تجميع الشركات حسب اليوم
      // ---------------------------------------------------------------------

      const departmentEntries = design.entries.filter(
        (entry) => Number(entry.departmentId) === Number(department.id),
      );

      const companiesByDay = {};

      DAYS.forEach(([code]) => {
        companiesByDay[code] = [];
      });

      departmentEntries
        .sort((a, b) => Number(a.sortOrder || 0) - Number(b.sortOrder || 0))
        .forEach((entry) => {
          if (!companiesByDay[entry.day]) return;

          const companyName = String(entry.supplierName || "").trim();

          if (companyName) {
            companiesByDay[entry.day].push(companyName);
          }
        });

      // أكبر عدد شركات في يوم واحد
      const maxRows = Math.max(
        1,
        ...Object.values(companiesByDay).map((companies) => companies.length),
      );

      // ---------------------------------------------------------------------
      // كتابة أسماء الشركات مباشرة تحت كل يوم
      // ---------------------------------------------------------------------

      for (let rowIndex = 0; rowIndex < maxRows; rowIndex++) {
        const excelRow = currentRow + rowIndex;

        DAYS.forEach(([code], dayIndex) => {
          const companyName = companiesByDay[code][rowIndex] || "";

          sheet.cell(excelRow, dayIndex + 1).value(companyName);
        });

        const rowRange = sheet.range(excelRow, 1, excelRow, 7);

        rowRange.style({
          fontSize: 11,
          fontColor: "263445",
          fill: rowIndex % 2 === 0 ? colors.white : colors.alternate,
          horizontalAlignment: "center",
          verticalAlignment: "center",
          wrapText: true,
          border: {
            style: "thin",
            color: colors.border,
          },
        });

        // ارتفاع مناسب للأسماء الطويلة
        let maxNameLength = 0;

        DAYS.forEach(([code]) => {
          const name = companiesByDay[code][rowIndex] || "";
          maxNameLength = Math.max(maxNameLength, name.length);
        });

        sheet
          .row(excelRow)
          .height(maxNameLength > 55 ? 48 : maxNameLength > 30 ? 38 : 30);
      }

      // تمييز الخلايا الفارغة
      for (let rowIndex = 0; rowIndex < maxRows; rowIndex++) {
        DAYS.forEach(([code], dayIndex) => {
          if (!companiesByDay[code][rowIndex]) {
            sheet.cell(currentRow + rowIndex, dayIndex + 1).style({
              fill: colors.empty,
            });
          }
        });
      }

      currentRow += maxRows;

      // في حالة عدم وجود شركات
      if (!departmentEntries.length) {
        sheet.range(currentRow, 1, currentRow, 7).merged(true);

        sheet.cell(currentRow, 1).value("لا توجد شركات مسجلة لهذا القسم");

        sheet.cell(currentRow, 1).style({
          italic: true,
          fontColor: "7B8794",
          fill: colors.empty,
          horizontalAlignment: "center",
          verticalAlignment: "center",
        });

        sheet.row(currentRow).height(30);

        currentRow++;
      }

      // مسافة بين الأقسام
      currentRow++;
      sheet.row(currentRow - 1).height(14);
    }

    // -----------------------------------------------------------------------
    // إعدادات الطباعة والتنسيق النهائي
    // -----------------------------------------------------------------------

    sheet.usedRange().style({
      verticalAlignment: "center",
      wrapText: true,
    });

    // تثبيت صفوف العنوان
    sheet.freezePanes(3, 1);

    // -----------------------------------------------------------------------
    // إرسال الملف
    // -----------------------------------------------------------------------

    const buffer = await workbook.outputAsync();

    const safeName = design.name.replace(/[\\/:*?"<>|]+/g, "_");

    res.setHeader(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    );

    res.setHeader(
      "Content-Disposition",
      `attachment; filename*=UTF-8''${encodeURIComponent(safeName)}.xlsx`,
    );

    return res.send(Buffer.from(buffer));
  } catch (e) {
    return fail(res, e);
  }
}
