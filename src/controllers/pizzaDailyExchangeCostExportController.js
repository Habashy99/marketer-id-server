
import { retailPoolPromise, sql } from "../config/db.js";
import XlsxPopulate from "xlsx-populate";

const MANUFACTURED_SUPPLIER_NAME = "جملة ماركت & مصنعات";
const MANUFACTURING_TYPE = "pizza";

// التقريب لأعلى لأقرب جنيه صحيح
// 66.3 = 67
// 63.26 = 64
const roundCostUp = (value) => {
  if (value === null || value === undefined) return null;

  const number = Number(value);

  return Number.isFinite(number)
    ? Math.ceil(number - 1e-10)
    : null;
};

class PizzaDailyExchangeCostExportController {
  static async exportExcel(req, res) {
    try {
      // التاريخ يُستخدم للعرض داخل ملف Excel فقط
      const requestedDate = String(req.query.date || "").trim();

      if (!/^\d{4}-\d{2}-\d{2}$/.test(requestedDate)) {
        return res.status(400).json({
          success: false,
          message: "يرجى تحديد تاريخ صحيح",
        });
      }

      const pool = await retailPoolPromise;

      // جلب جميع منتجات البيتزا المصنعة
      // مع آخر تكلفة مسجلة لكل منتج
      const result = await pool
        .request()
        .input(
          "manufacturingType",
          sql.VarChar(20),
          MANUFACTURING_TYPE
        )
        .query(`
          SELECT
            cp.Id AS ProductId,
            cp.ProductCode,
            cp.Itemean,
            cp.Barcode,
            cp.ProductName,
            latestCost.UnitCost AS CalculatedCost

          FROM dbo.CostProducts cp

          OUTER APPLY (
            SELECT TOP (1)
              pcc.UnitCost
            FROM dbo.ProductCurrentCosts pcc
            WHERE pcc.ProductId = cp.Id
            ORDER BY
              pcc.EffectiveDate DESC,
              pcc.Id DESC
          ) latestCost

          WHERE
            cp.ProductCategory = 'MANUFACTURED'
            AND cp.IsActive = 1
            AND latestCost.UnitCost IS NOT NULL

            AND EXISTS (
              SELECT 1
              FROM dbo.ProductRecipes recipe
              WHERE recipe.ProductId = cp.Id
                AND LOWER(
                  LTRIM(RTRIM(recipe.ManufacturingType))
                ) = LOWER(@manufacturingType)
                AND recipe.IsActive = 1
            )

          ORDER BY
            cp.ProductName,
            cp.Id;
        `);

      const products = result.recordset || [];

      if (!products.length) {
        return res.status(404).json({
          success: false,
          message: "لا توجد منتجات بيتزا مصنعة لها تكلفة مسجلة",
        });
      }

      // إنشاء ملف Excel
      const workbook = await XlsxPopulate.fromBlankAsync();
      const sheet = workbook.sheet(0).name("تكلفة البيتزا");

      const firstDataRow = 5;
      const lastDataRow = firstDataRow + products.length - 1;

      // التاريخ
      sheet.cell("A1").value("تاريخ");
      sheet.cell("B1").value(requestedDate);

      sheet.range("A1:B1").style({
        bold: true,
        horizontalAlignment: "center",
        verticalAlignment: "center",
      });

      sheet.cell("A1").style({
        fill: "1F4E78",
        fontColor: "FFFFFF",
      });

      sheet.cell("B1").style({
        fill: "D9EAF7",
        bold: true,
      });

      // عناوين الأعمدة
      const headers = [
        "اسم الصنف",
        "رقم الكارتة",
        "الباركود",
        "اسم المورد",
        "التكلفة",
      ];

      // دمج خلايا العناوين رأسياً للحفاظ على شكل التنسيق
      headers.forEach((header, index) => {
        const column = index + 1;

        sheet.cell(3, column).value(header);
        sheet.range(3, column, 4, column).merged(true);
      });

      sheet.range("A3:E4").style({
        bold: true,
        fill: "1F4E78",
        fontColor: "FFFFFF",
        horizontalAlignment: "center",
        verticalAlignment: "center",
        wrapText: true,
      });

      // تجهيز بيانات المنتجات
      const rows = products.map((item) => [
        item.ProductName || "",
        item.Itemean ? String(item.Itemean).trim() : "",
        item.Barcode ? String(item.Barcode).trim() : "",
        MANUFACTURED_SUPPLIER_NAME,
        roundCostUp(item.CalculatedCost),
      ]);

      // إدخال البيانات في Excel
      sheet.cell(firstDataRow, 1).value(rows);

      // التنسيق العام للبيانات
      sheet.range(
        firstDataRow,
        1,
        lastDataRow,
        5
      ).style({
        horizontalAlignment: "center",
        verticalAlignment: "center",
        wrapText: true,
        border: {
          style: "thin",
          color: "D9E2F3",
        },
      });

      // تنسيق اسم الصنف
      sheet.range(
        firstDataRow,
        1,
        lastDataRow,
        1
      ).style({
        horizontalAlignment: "right",
        bold: true,
      });

      // تنسيق رقم الكارتة
      sheet.range(
        firstDataRow,
        2,
        lastDataRow,
        2
      ).style({
        horizontalAlignment: "center",
        numberFormat: "@",
      });

      // تنسيق الباركود
      sheet.range(
        firstDataRow,
        3,
        lastDataRow,
        3
      ).style({
        horizontalAlignment: "center",
        numberFormat: "@",
      });

      // تنسيق اسم المورد
      sheet.range(
        firstDataRow,
        4,
        lastDataRow,
        4
      ).style({
        horizontalAlignment: "center",
      });

      // تنسيق التكلفة
      sheet.range(
        firstDataRow,
        5,
        lastDataRow,
        5
      ).style({
        numberFormat: "0",
        bold: true,
        fill: "E2F0D9",
      });

      // تنسيق ارتفاع الصفوف
      sheet.row(1).height(30);
      sheet.row(3).height(35);
      sheet.row(4).height(28);

      for (
        let row = firstDataRow;
        row <= lastDataRow;
        row += 1
      ) {
        sheet.row(row).height(25);
      }

      // تنسيق عرض الأعمدة
      sheet.column(1).width(35);
      sheet.column(2).width(20);
      sheet.column(3).width(22);
      sheet.column(4).width(30);
      sheet.column(5).width(15);

      // تثبيت صفوف العناوين
      sheet.freezePanes(4, 0);

      // تصدير ملف Excel
      const buffer = await workbook.outputAsync();

      res.setHeader(
        "Content-Type",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
      );

      res.setHeader(
        "Content-Disposition",
        `attachment; filename="pizza-daily-exchange-cost-${requestedDate}.xlsx"`
      );

      return res.send(Buffer.from(buffer));

    } catch (error) {
      console.error(
        "Pizza daily exchange cost Excel export error:",
        error
      );

      return res.status(500).json({
        success: false,
        message: "حدث خطأ أثناء تنفيذ تكلفة البيتزا وتصدير ملف Excel",
      });
    }
  }
}

export default PizzaDailyExchangeCostExportController;
