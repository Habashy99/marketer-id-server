import { retailPoolPromise, sql } from "../config/db.js";
import XlsxPopulate from "xlsx-populate";

const SELLING_CATEGORIES = [
  { name: "الإسكندرية", field: "AlexandriaMargin" },
  { name: "القاهرة", field: "CairoMargin" },
  { name: "المنصورة", field: "MansouraMargin" },
  { name: "الساحل الشمالي", field: "NorthCoastMargin" },
  { name: "الغردقة", field: "HurghadaMargin" },
  { name: "الجيزة", field: "GizaMargin" },
  { name: "أسيوط", field: "AssiutMargin" },
];

const MANUFACTURED_SUPPLIER_CODE = 1929;
const MANUFACTURED_SUPPLIER_NAME = "جملة ماركت & مصنعات";

// هذا الملف خاص بمنتجات تصنيع الفراخ فقط.
const MANUFACTURING_TYPE = "poultry";

const roundTo3 = (value) =>
  Math.round((Number(value) + Number.EPSILON) * 1000) / 1000;

// تقريب التكلفة وسعر البيع لأعلى إلى أقرب جنيه صحيح.
const roundSellingPriceUp = (value) =>
  Math.ceil(Number(value) - 1e-10);

const roundCostUp = (value) => {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? roundSellingPriceUp(number) : null;
};

const getCalculationMethodLabel = (method, factorSource) => {
  if (factorSource === "DIRECT") return "تكلفة مسجلة مباشرة";

  if (method === "FACTOR_THEN_AMOUNT") {
    return "المعامل ثم الإضافة";
  }

  if (method === "AMOUNT_THEN_FACTOR" || !method) {
    return "الإضافة ثم المعامل";
  }

  return method;
};

class DailyExchangeExportController {
  static async exportExcel(req, res) {
    try {
      const exchangeDate = String(req.query.date || "").trim();

      if (!/^\d{4}-\d{2}-\d{2}$/.test(exchangeDate)) {
        return res.status(400).json({
          success: false,
          message: "يرجى تحديد تاريخ بورصة صحيح",
        });
      }

      const pool = await retailPoolPromise;

      const result = await pool
        .request()
        .input("exchangeDate", sql.Date, exchangeDate)
        .input(
          "manufacturedSupplierCode",
          sql.Int,
          MANUFACTURED_SUPPLIER_CODE,
        )
        .input(
          "manufacturingType",
          sql.VarChar(20),
          MANUFACTURING_TYPE,
        )
        .query(`
          ;WITH SelectedExchange AS (
            SELECT TOP (1)
              Id,
              ExchangeDate,
              WhitePrice,
              BaladiPrice
            FROM dbo.DailyExchanges
            WHERE CAST(ExchangeDate AS DATE) <= @exchangeDate
            ORDER BY CAST(ExchangeDate AS DATE) DESC, Id DESC
          ),

          EffectiveDate AS (
            SELECT COALESCE(
              (SELECT TOP (1) CAST(ExchangeDate AS DATE) FROM SelectedExchange),
              @exchangeDate
            ) AS Value
          ),

          /* ---------------------------------------------------------
             منتجات البورصة الحالية
          --------------------------------------------------------- */
          ProductRows AS (
            SELECT
              dep.ProductId,
              dep.ExchangeType,
              cp.ProductCode,
              cp.Itemean,
              cp.Barcode,
              cp.ProductName,
              cp.BaseUnit,
              se.Id AS ExchangeId,
              se.ExchangeDate,
              se.WhitePrice,
              se.BaladiPrice,
              CASE
                WHEN dep.ExchangeType = 'BALADI'
                  THEN se.BaladiPrice
                ELSE se.WhitePrice
              END AS MarketPrice
            FROM SelectedExchange se
            INNER JOIN dbo.DailyExchangeProducts dep
              ON dep.ExchangeId = se.Id
            INNER JOIN dbo.CostProducts cp
              ON cp.Id = dep.ProductId
          ),

          /* ---------------------------------------------------------
             حساب تكاليف الموردين: أساسي وفروع
          --------------------------------------------------------- */
          CandidateRows AS (
            SELECT
              pr.ProductId,
              pr.MarketPrice,
              cps.SupplierId,
              sfp.Id AS FactorProductId,
              sfp.BaseFactor AS Factor,
              ISNULL(sfp.BaseAdditionalAmount, 0) AS AdditionalAmount,
              ISNULL(
                sfp.CalculationMethod,
                'AMOUNT_THEN_FACTOR'
              ) AS CalculationMethod,
              CAST(NULL AS INT) AS BranchId,
              'BASE' AS FactorSource
            FROM ProductRows pr
            INNER JOIN dbo.CostProductSuppliers cps
              ON cps.ProductId = pr.ProductId
             AND cps.IsActive = 1
            INNER JOIN dbo.SupplierFactors sf
              ON sf.SupplierId = cps.SupplierId
             AND sf.StartDate <= CAST(pr.ExchangeDate AS DATE)
             AND (
               sf.EndDate IS NULL
               OR sf.EndDate >= CAST(pr.ExchangeDate AS DATE)
             )
            INNER JOIN dbo.SupplierFactorProducts sfp
              ON sfp.SupplierFactorId = sf.Id
             AND sfp.ProductId = pr.ProductId
            WHERE pr.MarketPrice IS NOT NULL

            UNION ALL

            SELECT
              pr.ProductId,
              pr.MarketPrice,
              cps.SupplierId,
              sfp.Id AS FactorProductId,
              sfo.Factor,
              ISNULL(sfo.AdditionalAmount, 0) AS AdditionalAmount,
              ISNULL(
                sfp.CalculationMethod,
                'AMOUNT_THEN_FACTOR'
              ) AS CalculationMethod,
              sfo.BranchId,
              'BRANCH' AS FactorSource
            FROM ProductRows pr
            INNER JOIN dbo.CostProductSuppliers cps
              ON cps.ProductId = pr.ProductId
             AND cps.IsActive = 1
            INNER JOIN dbo.SupplierFactors sf
              ON sf.SupplierId = cps.SupplierId
             AND sf.StartDate <= CAST(pr.ExchangeDate AS DATE)
             AND (
               sf.EndDate IS NULL
               OR sf.EndDate >= CAST(pr.ExchangeDate AS DATE)
             )
            INNER JOIN dbo.SupplierFactorProducts sfp
              ON sfp.SupplierFactorId = sf.Id
             AND sfp.ProductId = pr.ProductId
            INNER JOIN dbo.SupplierFactorBranchOverrides sfo
              ON sfo.SupplierFactorProductId = sfp.Id
            WHERE pr.MarketPrice IS NOT NULL
          ),

          /* ---------------------------------------------------------
             حساب التكلفة الفعلية لكل مرشح
          --------------------------------------------------------- */
          CalculatedCandidates AS (
            SELECT
              cr.*,
              CAST(
                ROUND(
                  CASE
                    WHEN cr.CalculationMethod = 'FACTOR_THEN_AMOUNT'
                      THEN (
                        cr.MarketPrice * cr.Factor
                      ) + cr.AdditionalAmount
                    ELSE (
                      cr.MarketPrice + cr.AdditionalAmount
                    ) * cr.Factor
                  END,
                  3
                ) AS DECIMAL(18, 3)
              ) AS CalculatedCost
            FROM CandidateRows cr
            WHERE cr.Factor IS NOT NULL
          ),

          /* ---------------------------------------------------------
             اختيار أعلى تكلفة فعلية لكل مورد
          --------------------------------------------------------- */
          SupplierCandidateRanking AS (
            SELECT
              cc.*,
              ROW_NUMBER() OVER (
                PARTITION BY cc.ProductId, cc.SupplierId
                ORDER BY
                  cc.CalculatedCost DESC,
                  cc.Factor DESC,
                  CASE
                    WHEN cc.BranchId IS NULL THEN 0
                    ELSE 1
                  END,
                  cc.BranchId ASC,
                  cc.FactorProductId ASC
              ) AS SupplierRowNumber
            FROM CalculatedCandidates cc
          ),

          BestCostPerSupplier AS (
            SELECT *
            FROM SupplierCandidateRanking
            WHERE SupplierRowNumber = 1
          ),

          /* ---------------------------------------------------------
             اختيار أعلى تكلفة بين الموردين لكل منتج
          --------------------------------------------------------- */
          ProductCostRanking AS (
            SELECT
              bcs.*,
              ROW_NUMBER() OVER (
                PARTITION BY bcs.ProductId
                ORDER BY
                  bcs.CalculatedCost DESC,
                  bcs.SupplierId ASC
              ) AS ProductRowNumber
            FROM BestCostPerSupplier bcs
          ),

          BestProductCosts AS (
            SELECT *
            FROM ProductCostRanking
            WHERE ProductRowNumber = 1
          ),

          /* ---------------------------------------------------------
             هوامش الربح
          --------------------------------------------------------- */
          MarginRanking AS (
            SELECT
              ppm.ProductId,
              ppm.SellingCategory,
              ppm.ProfitMargin,
              ROW_NUMBER() OVER (
                PARTITION BY
                  ppm.ProductId,
                  ppm.SellingCategory
                ORDER BY
                  ppm.StartDate DESC,
                  ppm.CreatedAt DESC,
                  ppm.Id DESC
              ) AS MarginRowNumber
            FROM dbo.ProductProfitMargins ppm
            CROSS JOIN EffectiveDate ed
            WHERE ppm.StartDate <= ed.Value
              AND (
                ppm.EndDate IS NULL
                OR ppm.EndDate >= ed.Value
              )
          ),

          ProductMargins AS (
            SELECT
              ProductId,
              MAX(
                CASE
                  WHEN SellingCategory = N'الإسكندرية'
                    THEN ProfitMargin
                END
              ) AS AlexandriaMargin,
              MAX(
                CASE
                  WHEN SellingCategory = N'القاهرة'
                    THEN ProfitMargin
                END
              ) AS CairoMargin,
              MAX(
                CASE
                  WHEN SellingCategory = N'المنصورة'
                    THEN ProfitMargin
                END
              ) AS MansouraMargin,
              MAX(
                CASE
                  WHEN SellingCategory = N'الساحل الشمالي'
                    THEN ProfitMargin
                END
              ) AS NorthCoastMargin,
              MAX(
                CASE
                  WHEN SellingCategory = N'الغردقة'
                    THEN ProfitMargin
                END
              ) AS HurghadaMargin,
              MAX(
                CASE
                  WHEN SellingCategory = N'الجيزة'
                    THEN ProfitMargin
                END
              ) AS GizaMargin,
              MAX(
                CASE
                  WHEN SellingCategory = N'أسيوط'
                    THEN ProfitMargin
                END
              ) AS AssiutMargin
            FROM MarginRanking
            WHERE MarginRowNumber = 1
            GROUP BY ProductId
          ),

          /* ---------------------------------------------------------
             المنتجات المصنعة - فراخ فقط
          --------------------------------------------------------- */
          ManufacturedProducts AS (
            SELECT
              cp.Id AS ProductId,
              cp.ProductCode,
              cp.Barcode,
              cp.Itemean,
              cp.ProductName,
              ed.Value AS ExchangeDate,

              CAST(NULL AS DECIMAL(18, 3)) AS WhitePrice,
              CAST(NULL AS DECIMAL(18, 3)) AS BaladiPrice,

              @manufacturedSupplierCode AS SupplierCode,
              CAST(
                N'جملة ماركت & مصنعات' AS NVARCHAR(200)
              ) AS SupplierName,

              CAST(NULL AS DECIMAL(18, 6)) AS Factor,
              CAST(0 AS DECIMAL(18, 3)) AS AdditionalAmount,
              CAST(NULL AS VARCHAR(30)) AS CalculationMethod,
              CAST('DIRECT' AS VARCHAR(10)) AS FactorSource,

              CAST(latestCost.UnitCost AS DECIMAL(18, 3))
                AS CalculatedCost,

              pm.AlexandriaMargin,
              pm.CairoMargin,
              pm.MansouraMargin,
              pm.NorthCoastMargin,
              pm.HurghadaMargin,
              pm.GizaMargin,
              pm.AssiutMargin

            FROM dbo.CostProducts cp
            CROSS JOIN EffectiveDate ed

            OUTER APPLY (
              SELECT TOP (1)
                pcc.UnitCost
              FROM dbo.ProductCurrentCosts pcc
              WHERE pcc.ProductId = cp.Id
                AND CAST(pcc.EffectiveDate AS DATE) <= ed.Value
              ORDER BY
                pcc.EffectiveDate DESC,
                pcc.Id DESC
            ) latestCost

            LEFT JOIN ProductMargins pm
              ON pm.ProductId = cp.Id

            WHERE cp.ProductCategory = 'MANUFACTURED'
              AND cp.IsActive = 1
              AND latestCost.UnitCost IS NOT NULL
              AND EXISTS (
                SELECT 1
                FROM dbo.ProductRecipes recipe
                WHERE recipe.ProductId = cp.Id
                  AND LOWER(
                    LTRIM(RTRIM(recipe.ManufacturingType))
                  ) = LOWER(@manufacturingType)
              )
          )

          /* ---------------------------------------------------------
             النتيجة النهائية:
             1. منتجات البورصة
             2. منتجات الفراخ المصنعة فقط
          --------------------------------------------------------- */

          SELECT
            pr.ProductId,
            pr.ProductCode,
            pr.Barcode,
            pr.Itemean,
            pr.ProductName,
            pr.ExchangeDate,
            pr.WhitePrice,
            pr.BaladiPrice,

            bpc.SupplierId AS SupplierCode,
            ss.a_name AS SupplierName,
            bpc.Factor,
            bpc.AdditionalAmount,
            bpc.CalculationMethod,
            bpc.FactorSource,
            bpc.CalculatedCost,

            pm.AlexandriaMargin,
            pm.CairoMargin,
            pm.MansouraMargin,
            pm.NorthCoastMargin,
            pm.HurghadaMargin,
            pm.GizaMargin,
            pm.AssiutMargin

          FROM ProductRows pr

          LEFT JOIN BestProductCosts bpc
            ON bpc.ProductId = pr.ProductId

          LEFT JOIN dbo.sys_supplier ss
            ON ss.supplierno = bpc.SupplierId

          LEFT JOIN ProductMargins pm
            ON pm.ProductId = pr.ProductId

          UNION ALL

          SELECT
            mp.ProductId,
            mp.ProductCode,
            mp.Barcode,
            mp.Itemean,
            mp.ProductName,
            mp.ExchangeDate,
            mp.WhitePrice,
            mp.BaladiPrice,
            mp.SupplierCode,
            mp.SupplierName,
            mp.Factor,
            mp.AdditionalAmount,
            mp.CalculationMethod,
            mp.FactorSource,
            mp.CalculatedCost,
            mp.AlexandriaMargin,
            mp.CairoMargin,
            mp.MansouraMargin,
            mp.NorthCoastMargin,
            mp.HurghadaMargin,
            mp.GizaMargin,
            mp.AssiutMargin

          FROM ManufacturedProducts mp

          ORDER BY
            ProductName,
            ProductId;
        `);

      // جلب أسعار البورصة بشكل مستقل حتى لا تعتمد على أول صف،
      // فقد يكون أول صف من منتجات التصنيع وأسعاره NULL.
      const exchangeSummaryResult = await pool
        .request()
        .input("exchangeDate", sql.Date, exchangeDate)
        .query(`
          SELECT TOP (1)
            CONVERT(CHAR(10), ExchangeDate, 23) AS ExchangeDate,
            WhitePrice,
            BaladiPrice
          FROM dbo.DailyExchanges
          WHERE CAST(ExchangeDate AS DATE) <= @exchangeDate
          ORDER BY CAST(ExchangeDate AS DATE) DESC, Id DESC
        `);

      const exchangeSummary = exchangeSummaryResult.recordset[0] ?? null;

      if (!result.recordset.length) {
        return res.status(404).json({
          success: false,
          message:
            "لا توجد منتجات مسجلة في البورصة أو منتجات فراخ مصنعة بهذا التاريخ",
        });
      }

      /* ---------------------------------------------------------
         تجهيز صفوف Excel
         التكلفة المعروضة مقربة لأعلى، بينما سعر البيع يُحسب
         من التكلفة الفعلية ذات الكسور كما في المعادلة الأصلية.
      --------------------------------------------------------- */
      const rows = result.recordset.map((item) => {
        const cost =
          item.CalculatedCost === null ||
          item.CalculatedCost === undefined
            ? null
            : Number(item.CalculatedCost);

        const additionalAmount =
          item.AdditionalAmount === null ||
          item.AdditionalAmount === undefined
            ? null
            : Number(item.AdditionalAmount);

        const row = [
          item.SupplierCode ?? "",
          item.SupplierName ?? "",
          item.Barcode ?? "",
          item.Itemean ?? "",
          item.ProductName ?? "",
          item.FactorSource === "DIRECT"
            ? "—"
            : item.Factor === null || item.Factor === undefined
              ? null
              : Number(item.Factor),
          item.FactorSource === "DIRECT" ? "—" : additionalAmount,
          getCalculationMethodLabel(
            item.CalculationMethod,
            item.FactorSource,
          ),
          roundCostUp(cost),
        ];

        for (const category of SELLING_CATEGORIES) {
          const rawMargin = item[category.field];

          const margin =
            rawMargin === null || rawMargin === undefined
              ? null
              : Number(rawMargin);

          const sellingPrice =
            cost === null || margin === null
              ? null
              : roundSellingPriceUp(
                  cost * (1 + margin / 100),
                );

          row.push(margin, sellingPrice);
        }

        return row;
      });

      /* ---------------------------------------------------------
         إنشاء ملف Excel
      --------------------------------------------------------- */
      const workbook = await XlsxPopulate.fromBlankAsync();
      const sheet = workbook.sheet(0).name("تنفيذ البيع");

      const baseColumnCount = 9;
      const totalColumns =
        baseColumnCount + SELLING_CATEGORIES.length * 2;
      const firstDataRow = 5;
      const lastDataRow = firstDataRow + rows.length - 1;

      // بيانات التقرير أعلى الجدول
      sheet.cell("A1").value("تاريخ التنفيذ");
      sheet.cell("B1").value(
        exchangeSummary?.ExchangeDate
          ? String(exchangeSummary.ExchangeDate).slice(0, 10)
          : exchangeDate,
      );

      sheet.cell("D1").value("البورصة بلدي");
      sheet.cell("E1").value(
        !exchangeSummary ||
        exchangeSummary.BaladiPrice === null ||
        exchangeSummary.BaladiPrice === undefined
          ? ""
          : Number(exchangeSummary.BaladiPrice),
      );

      sheet.cell("G1").value("البورصة أبيض");
      sheet.cell("H1").value(
        !exchangeSummary ||
        exchangeSummary.WhitePrice === null ||
        exchangeSummary.WhitePrice === undefined
          ? ""
          : Number(exchangeSummary.WhitePrice),
      );

      sheet.range("A1:H1").style({
        bold: true,
        horizontalAlignment: "center",
        verticalAlignment: "center",
      });

      sheet.range("A1:A1").style({
        fill: "1F4E78",
        fontColor: "FFFFFF",
      });

      sheet.range("D1:D1").style({
        fill: "1F4E78",
        fontColor: "FFFFFF",
      });

      sheet.range("G1:G1").style({
        fill: "1F4E78",
        fontColor: "FFFFFF",
      });

      sheet.range("B1:B1").style({
        fill: "D9EAF7",
        bold: true,
      });

      sheet.range("E1:E1").style({
        fill: "D9EAF7",
        bold: true,
        numberFormat: "0.000",
      });

      sheet.range("H1:H1").style({
        fill: "D9EAF7",
        bold: true,
        numberFormat: "0.000",
      });

      // عناوين الأعمدة الأساسية
      const baseHeaders = [
        "كود المورد",
        "اسم المورد",
        "كود الصنف (Barcode)",
        "رقم الصنف (Itemean)",
        "اسم الصنف",
        "أعلى معامل",
        "التكلفة المضافة",
        "طريقة الحساب",
        "التكلفة",
      ];

      baseHeaders.forEach((header, index) => {
        const column = index + 1;

        sheet.cell(3, column).value(header);
        sheet.range(3, column, 4, column).merged(true);
      });

      // عناوين فئات البيع
      SELLING_CATEGORIES.forEach((category, index) => {
        const marginColumn = baseColumnCount + 1 + index * 2;
        const sellingColumn = marginColumn + 1;

        sheet
          .range(3, marginColumn, 3, sellingColumn)
          .merged(true);

        sheet.cell(3, marginColumn).value(category.name);
        sheet.cell(4, marginColumn).value("هامش الربح %");
        sheet.cell(4, sellingColumn).value("سعر البيع");
      });

      // إدراج البيانات
      sheet.cell(firstDataRow, 1).value(rows);

      // تنسيق عناوين الجدول
      sheet.range(3, 1, 3, totalColumns).style({
        bold: true,
        fill: "1F4E78",
        fontColor: "FFFFFF",
        horizontalAlignment: "center",
        verticalAlignment: "center",
        wrapText: true,
      });

      sheet.range(4, 1, 4, totalColumns).style({
        bold: true,
        fill: "D9EAF7",
        fontColor: "1F2937",
        horizontalAlignment: "center",
        verticalAlignment: "center",
        wrapText: true,
      });

      // تنسيق بيانات الأصناف
      if (rows.length) {
        sheet
          .range(firstDataRow, 1, lastDataRow, totalColumns)
          .style({
            horizontalAlignment: "center",
            verticalAlignment: "center",
            wrapText: true,
          });

        // تنسيق المعامل والتكلفة المضافة
        sheet
          .range(firstDataRow, 6, lastDataRow, 7)
          .style("numberFormat", "0.000");

        // التكلفة المعروضة بعد التقريب لأعلى
        sheet
          .range(firstDataRow, 9, lastDataRow, 9)
          .style({
            numberFormat: "0",
            bold: true,
          });

        // تنسيق الهوامش وأسعار البيع
        SELLING_CATEGORIES.forEach((category, index) => {
          const marginColumn = baseColumnCount + 1 + index * 2;
          const sellingColumn = marginColumn + 1;

          sheet
            .range(
              firstDataRow,
              marginColumn,
              lastDataRow,
              marginColumn,
            )
            .style("numberFormat", '0.00"%"');

          // سعر البيع جنيه صحيح بدون كسور
          sheet
            .range(
              firstDataRow,
              sellingColumn,
              lastDataRow,
              sellingColumn,
            )
            .style("numberFormat", "0");
        });

        // الحدود
        sheet
          .range(firstDataRow, 1, lastDataRow, totalColumns)
          .style({
            border: {
              style: "thin",
              color: "D9E2F3",
            },
          });
      }

      // ارتفاعات الصفوف
      sheet.row(1).height(30);
      sheet.row(3).height(30);
      sheet.row(4).height(28);

      for (
        let row = firstDataRow;
        row <= lastDataRow;
        row += 1
      ) {
        sheet.row(row).height(25);
      }

      // عرض الأعمدة الأساسية
      sheet.column(1).width(15);
      sheet.column(2).width(24);
      sheet.column(3).width(20);
      sheet.column(4).width(20);
      sheet.column(5).width(30);
      sheet.column(6).width(15);
      sheet.column(7).width(17);
      sheet.column(8).width(38);
      sheet.column(9).width(15);

      // عرض أعمدة الفئات
      for (
        let column = baseColumnCount + 1;
        column <= totalColumns;
        column += 1
      ) {
        sheet.column(column).width(17);
      }

      // تثبيت صفوف العناوين
      sheet.freezePanes(4, 0);

      const buffer = await workbook.outputAsync();

      res.setHeader(
        "Content-Type",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      );

      res.setHeader(
        "Content-Disposition",
        `attachment; filename="daily-exchange-${exchangeDate}.xlsx"`,
      );

      return res.send(Buffer.from(buffer));
    } catch (error) {
      console.error("Daily exchange Excel export error:", error);

      return res.status(500).json({
        success: false,
        message: "حدث خطأ أثناء تصدير ملف البورصة",
      });
    }
  }
}

export default DailyExchangeExportController;
