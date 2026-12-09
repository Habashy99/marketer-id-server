
import { retailPoolPromise, sql } from "../config/db.js";
import XlsxPopulate from "xlsx-populate";

const MANUFACTURED_SUPPLIER_CODE = 1929;
const MANUFACTURED_SUPPLIER_NAME = "جملة ماركت & مصنعات";

// تقريب التكلفة لأعلى جنيه صحيح.
// 98.20 تصبح 99، و98 تصبح 98.
const roundCostUp = (value) => {
  if (value === null || value === undefined) return null;

  const number = Number(value);

  if (!Number.isFinite(number)) return null;

  return Math.ceil(number - 1e-10);
};

class DailyExchangeCostExportController {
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
          "manufacturedSupplierName",
          sql.NVarChar(200),
          MANUFACTURED_SUPPLIER_NAME,
        )
        .query(`
          /* ---------------------------------------------------------
             أسعار البورصة للتاريخ المحدد
          --------------------------------------------------------- */
          SELECT TOP (1)
            Id,
            ExchangeDate,
            WhitePrice,
            BaladiPrice

          FROM dbo.DailyExchanges

          WHERE CAST(ExchangeDate AS DATE) = @exchangeDate

          ORDER BY Id DESC;


          /* ---------------------------------------------------------
             حساب تكاليف الموردين
          --------------------------------------------------------- */
          ;WITH SelectedExchange AS (
            SELECT TOP (1)
              Id,
              ExchangeDate,
              WhitePrice,
              BaladiPrice

            FROM dbo.DailyExchanges

            WHERE CAST(ExchangeDate AS DATE) = @exchangeDate

            ORDER BY Id DESC
          ),

          /* ---------------------------------------------------------
             منتجات البورصة المحددة في التاريخ المطلوب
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
             معاملات المورد الأساسية
          --------------------------------------------------------- */
          BaseCandidates AS (
            SELECT
              pr.ProductId,
              pr.MarketPrice,

              cps.SupplierId,

              sfp.Id AS FactorProductId,
              sfp.BaseFactor AS Factor,

              ISNULL(
                sfp.BaseAdditionalAmount,
                0
              ) AS AdditionalAmount,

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
             AND sf.StartDate <= @exchangeDate
             AND (
               sf.EndDate IS NULL
               OR sf.EndDate >= @exchangeDate
             )

            INNER JOIN dbo.SupplierFactorProducts sfp
              ON sfp.SupplierFactorId = sf.Id
             AND sfp.ProductId = pr.ProductId

            WHERE pr.MarketPrice IS NOT NULL
          ),

          /* ---------------------------------------------------------
             معاملات الفروع
          --------------------------------------------------------- */
          BranchCandidates AS (
            SELECT
              pr.ProductId,
              pr.MarketPrice,

              cps.SupplierId,

              sfp.Id AS FactorProductId,
              sfo.Factor,

              ISNULL(
                sfo.AdditionalAmount,
                0
              ) AS AdditionalAmount,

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
             AND sf.StartDate <= @exchangeDate
             AND (
               sf.EndDate IS NULL
               OR sf.EndDate >= @exchangeDate
             )

            INNER JOIN dbo.SupplierFactorProducts sfp
              ON sfp.SupplierFactorId = sf.Id
             AND sfp.ProductId = pr.ProductId

            INNER JOIN dbo.SupplierFactorBranchOverrides sfo
              ON sfo.SupplierFactorProductId = sfp.Id

            WHERE pr.MarketPrice IS NOT NULL
          ),

          /* ---------------------------------------------------------
             تجميع المرشحين
          --------------------------------------------------------- */
          CandidateRows AS (
            SELECT * FROM BaseCandidates

            UNION ALL

            SELECT * FROM BranchCandidates
          ),

          /* ---------------------------------------------------------
             حساب التكلفة الفعلية

             FACTOR_THEN_AMOUNT:
               (MarketPrice * Factor) + AdditionalAmount

             AMOUNT_THEN_FACTOR:
               (MarketPrice + AdditionalAmount) * Factor

             التقريب إلى 3 منازل عشرية قبل المقارنة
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
             اختيار أعلى تكلفة فعلية لكل صنف ولكل مورد

             المعامل المختار هو معامل نفس المرشح
          --------------------------------------------------------- */
          SupplierCandidateRanking AS (
            SELECT
              cc.*,

              ROW_NUMBER() OVER (
                PARTITION BY
                  cc.ProductId,
                  cc.SupplierId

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
            SELECT
              ProductId,
              SupplierId,
              Factor,
              CalculatedCost,
              BranchId,
              FactorSource

            FROM SupplierCandidateRanking

            WHERE SupplierRowNumber = 1
          ),

          /* ---------------------------------------------------------
             المنتجات المصنعة

             المورد الثابت 1929

             التكلفة من أحدث ProductCurrentCosts
             بتاريخ فعال لا يتجاوز تاريخ التقرير
          --------------------------------------------------------- */
          ManufacturedProducts AS (
            SELECT
              cp.Id AS ProductId,

              cp.ProductCode,
              cp.Barcode,
              cp.Itemean,
              cp.ProductName,

              latestCost.UnitCost AS CalculatedCost

            FROM dbo.CostProducts cp

            OUTER APPLY (
              SELECT TOP (1)
                pcc.UnitCost

              FROM dbo.ProductCurrentCosts pcc

              WHERE pcc.ProductId = cp.Id
                AND CAST(pcc.EffectiveDate AS DATE) <= @exchangeDate

              ORDER BY
                pcc.EffectiveDate DESC,
                pcc.Id DESC
            ) latestCost

            WHERE cp.ProductCategory = 'MANUFACTURED'
              AND cp.IsActive = 1
              AND latestCost.UnitCost IS NOT NULL
          )

          /* ---------------------------------------------------------
             النتيجة النهائية:

             1. كل منتج بورصة مع أفضل تكلفة لكل مورد.
             2. المنتجات المصنعة في عمود المورد الثابت.
          --------------------------------------------------------- */

          SELECT
            pr.ProductId,
            pr.ProductCode,
            pr.Barcode,
            pr.Itemean,
            pr.ProductName,

            bcs.SupplierId AS SupplierCode,
            ss.a_name AS SupplierName,

            bcs.Factor,
            bcs.CalculatedCost,

            CAST(0 AS BIT) AS IsManufactured

          FROM ProductRows pr

          INNER JOIN BestCostPerSupplier bcs
            ON bcs.ProductId = pr.ProductId

          LEFT JOIN dbo.sys_supplier ss
            ON ss.supplierno = bcs.SupplierId

          WHERE bcs.SupplierId <> @manufacturedSupplierCode

          UNION ALL

          /* المنتجات المصنعة */
          SELECT
            mp.ProductId,
            mp.ProductCode,
            mp.Barcode,
            mp.Itemean,
            mp.ProductName,

            @manufacturedSupplierCode AS SupplierCode,

            @manufacturedSupplierName AS SupplierName,

            CAST(NULL AS DECIMAL(18, 6)) AS Factor,

            CAST(
              mp.CalculatedCost AS DECIMAL(18, 3)
            ) AS CalculatedCost,

            CAST(1 AS BIT) AS IsManufactured

          FROM ManufacturedProducts mp

          ORDER BY
            ProductName,
            ProductId,
            SupplierCode;
        `);

      /* ---------------------------------------------------------
         قراءة نتائج الاستعلامين
      --------------------------------------------------------- */
      const exchangeRows = result.recordsets?.[0] || [];
      const productRows = result.recordsets?.[1] || [];

      const exchangeInfo = exchangeRows[0];

      if (!exchangeInfo) {
        return res.status(404).json({
          success: false,
          message: "لا توجد بورصة مسجلة بهذا التاريخ",
        });
      }

      if (!productRows.length) {
        return res.status(404).json({
          success: false,
          message:
            "لا توجد منتجات مسجلة في البورصة أو منتجات مصنعة بهذا التاريخ",
        });
      }

      /* ---------------------------------------------------------
         استخراج الموردين الفعليين من نتائج الحساب

         المورد يظهر فقط إذا كان لديه:
         - صنف من أصناف البورصة.
         - ارتباط نشط بالصنف.
         - معاملة سارية بتاريخ التقرير.
         - معامل صالح نتج عنه حساب تكلفة.
      --------------------------------------------------------- */
      const suppliersMap = new Map();

      for (const item of productRows) {
        if (item.IsManufactured) continue;

        if (
          item.SupplierCode === null ||
          item.SupplierCode === undefined
        ) {
          continue;
        }

        const supplierCode = String(item.SupplierCode);

        if (
          Number(supplierCode) === MANUFACTURED_SUPPLIER_CODE
        ) {
          continue;
        }

        if (!suppliersMap.has(supplierCode)) {
          suppliersMap.set(supplierCode, {
            code: item.SupplierCode,
            name:
              String(item.SupplierName || "").trim() ||
              supplierCode,
          });
        }
      }

      const supplierColumns = Array.from(
        suppliersMap.values(),
      ).sort((a, b) =>
        a.name.localeCompare(b.name, "ar"),
      );

      /* ---------------------------------------------------------
         تجميع المنتجات في صف واحد لكل صنف
      --------------------------------------------------------- */
      const productsMap = new Map();

      for (const item of productRows) {
        const productId = String(item.ProductId);

        if (!productsMap.has(productId)) {
          productsMap.set(productId, {
            ProductId: item.ProductId,
            ProductName: item.ProductName || "",
            Suppliers: new Map(),
            ManufacturedCost: null,
          });
        }

        const product = productsMap.get(productId);

        if (item.IsManufactured) {
          product.ManufacturedCost = roundCostUp(
            item.CalculatedCost,
          );

          continue;
        }

        if (
          item.SupplierCode === null ||
          item.SupplierCode === undefined
        ) {
          continue;
        }

        product.Suppliers.set(
          String(item.SupplierCode),
          {
            cost: roundCostUp(item.CalculatedCost),

            factor:
              item.Factor === null ||
              item.Factor === undefined
                ? null
                : Number(item.Factor),
          },
        );
      }

      /* ---------------------------------------------------------
         تجهيز صفوف Excel

         اسم الصنف
         تكلفة المورد الأول
         أعلى معامل المورد الأول
         تكلفة المورد الثاني
         أعلى معامل المورد الثاني
         ...
         جملة ماركت & مصنعات
      --------------------------------------------------------- */
      const products = Array.from(productsMap.values());

      const rows = products.map((product) => {
        const row = [product.ProductName];

        for (const supplier of supplierColumns) {
          const supplierData = product.Suppliers.get(
            String(supplier.code),
          );

          row.push(supplierData?.cost ?? null);
          row.push(supplierData?.factor ?? null);
        }

        row.push(product.ManufacturedCost);

        return row;
      });

      /* ---------------------------------------------------------
         إنشاء ملف Excel
      --------------------------------------------------------- */
      const workbook = await XlsxPopulate.fromBlankAsync();

      const sheet = workbook.sheet(0).name("تكلفة البورصة");

      const firstDataRow = 5;
      const productNameColumn = 1;
      const firstSupplierColumn = 2;

      const manufacturedColumn =
        firstSupplierColumn + supplierColumns.length * 2;

      const totalColumns = manufacturedColumn;
      const lastDataRow = firstDataRow + rows.length - 1;

      /* ---------------------------------------------------------
         بيانات التقرير أعلى الجدول
      --------------------------------------------------------- */
      sheet.cell("A1").value("تاريخ التنفيذ");
      sheet.cell("B1").value(exchangeDate);

      sheet.cell("D1").value("البورصة بلدي");
      sheet.cell("E1").value(
        exchangeInfo.BaladiPrice === null ||
        exchangeInfo.BaladiPrice === undefined
          ? ""
          : Number(exchangeInfo.BaladiPrice),
      );

      sheet.cell("G1").value("البورصة أبيض");
      sheet.cell("H1").value(
        exchangeInfo.WhitePrice === null ||
        exchangeInfo.WhitePrice === undefined
          ? ""
          : Number(exchangeInfo.WhitePrice),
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

      /* ---------------------------------------------------------
         عناوين الجدول

         الصف الثالث: اسم المورد
         الصف الرابع: التكلفة وأعلى معامل
      --------------------------------------------------------- */
      sheet.cell(3, productNameColumn).value("اسم الصنف");

      sheet
        .range(3, productNameColumn, 4, productNameColumn)
        .merged(true);

      for (
        let index = 0;
        index < supplierColumns.length;
        index += 1
      ) {
        const supplier = supplierColumns[index];

        const costColumn =
          firstSupplierColumn + index * 2;

        const factorColumn = costColumn + 1;

        sheet
          .range(3, costColumn, 3, factorColumn)
          .merged(true);

        sheet.cell(3, costColumn).value(supplier.name);

        sheet.cell(4, costColumn).value("التكلفة");
        sheet.cell(4, factorColumn).value("أعلى معامل");
      }

      // عمود المصنعات في نهاية الجدول
      sheet
        .range(
          3,
          manufacturedColumn,
          4,
          manufacturedColumn,
        )
        .merged(true);

      sheet
        .cell(3, manufacturedColumn)
        .value(MANUFACTURED_SUPPLIER_NAME);

      /* ---------------------------------------------------------
         إدراج البيانات
      --------------------------------------------------------- */
      sheet.cell(firstDataRow, 1).value(rows);

      /* ---------------------------------------------------------
         تنسيق رؤوس الجدول
      --------------------------------------------------------- */
      sheet
        .range(3, 1, 3, totalColumns)
        .style({
          bold: true,
          fill: "1F4E78",
          fontColor: "FFFFFF",
          horizontalAlignment: "center",
          verticalAlignment: "center",
          wrapText: true,
        });

      sheet
        .range(4, 1, 4, totalColumns)
        .style({
          bold: true,
          fill: "D9EAF7",
          fontColor: "1F2937",
          horizontalAlignment: "center",
          verticalAlignment: "center",
          wrapText: true,
        });

      /* ---------------------------------------------------------
         تنسيق بيانات المنتجات
      --------------------------------------------------------- */
      sheet
        .range(
          firstDataRow,
          1,
          lastDataRow,
          totalColumns,
        )
        .style({
          horizontalAlignment: "center",
          verticalAlignment: "center",
          wrapText: true,
          border: {
            style: "thin",
            color: "D9E2F3",
          },
        });

      // اسم الصنف
      sheet
        .range(
          firstDataRow,
          productNameColumn,
          lastDataRow,
          productNameColumn,
        )
        .style({
          horizontalAlignment: "right",
          bold: true,
        });

      // أعمدة الموردين
      for (
        let index = 0;
        index < supplierColumns.length;
        index += 1
      ) {
        const costColumn =
          firstSupplierColumn + index * 2;

        const factorColumn = costColumn + 1;

        // التكلفة بعد التقريب لأعلى جنيه
        sheet
          .range(
            firstDataRow,
            costColumn,
            lastDataRow,
            costColumn,
          )
          .style("numberFormat", "0");

        // المعامل الخاص بأعلى تكلفة فعلية
        sheet
          .range(
            firstDataRow,
            factorColumn,
            lastDataRow,
            factorColumn,
          )
          .style("numberFormat", "0.000");
      }

      // تكلفة جملة ماركت & مصنعات
      sheet
        .range(
          firstDataRow,
          manufacturedColumn,
          lastDataRow,
          manufacturedColumn,
        )
        .style({
          numberFormat: "0",
          bold: true,
          fill: "E2F0D9",
        });

      /* ---------------------------------------------------------
         ارتفاعات الصفوف
      --------------------------------------------------------- */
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

      /* ---------------------------------------------------------
         عرض الأعمدة
      --------------------------------------------------------- */
      sheet.column(productNameColumn).width(30);

      for (
        let index = 0;
        index < supplierColumns.length;
        index += 1
      ) {
        const costColumn =
          firstSupplierColumn + index * 2;

        const factorColumn = costColumn + 1;

        sheet.column(costColumn).width(16);
        sheet.column(factorColumn).width(16);
      }

      sheet.column(manufacturedColumn).width(25);

      /* ---------------------------------------------------------
         تثبيت صفوف العناوين
      --------------------------------------------------------- */
      sheet.freezePanes(4, 0);

      /* ---------------------------------------------------------
         إرسال ملف Excel
      --------------------------------------------------------- */
      const buffer = await workbook.outputAsync();

      res.setHeader(
        "Content-Type",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      );

      res.setHeader(
        "Content-Disposition",
        `attachment; filename="daily-exchange-cost-${exchangeDate}.xlsx"`,
      );

      return res.send(Buffer.from(buffer));
    } catch (error) {
      console.error(
        "Daily exchange cost Excel export error:",
        error,
      );

      return res.status(500).json({
        success: false,
        message: "حدث خطأ أثناء تصدير ملف تكلفة البورصة",
      });
    }
  }
}

export default DailyExchangeCostExportController;
