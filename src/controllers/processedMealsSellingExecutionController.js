import { retailPoolPromise, sql } from "../config/db.js";
import XlsxPopulate from "xlsx-populate";

const SELLING_CATEGORIES = [
  "الإسكندرية",
  "القاهرة",
  "المنصورة",
  "الساحل الشمالي",
  "الغردقة",
  "الجيزة",
  "أسيوط",
];

const processedMealsManagementSellingExecutionController = {
  async exportExcel(req, res) {
    try {
      const requestedDate = String(req.query.date || "").trim();

      if (!/^\d{4}-\d{2}-\d{2}$/.test(requestedDate)) {
        return res.status(400).json({
          success: false,
          message: "يرجى تحديد تاريخ تنفيذ بيع صحيح",
        });
      }

      const pool = await retailPoolPromise;

      // مصنعات الالمنتجات المصنعه فقط، وتكلفة التصنيع المسجلة حتى التاريخ المختار.
      const productsResult = await pool
        .request()
        .input("AsOfDate", sql.Date, requestedDate).query(`
          SELECT
            cp.Id AS productId,
            cp.ProductCode AS productCode,
            LTRIM(RTRIM(ISNULL(cp.Barcode, ''))) AS barcode,
            LTRIM(RTRIM(ISNULL(cp.Itemean, ''))) AS itemean,
            cp.ProductName AS productName,
            cp.BaseUnit AS baseUnit,
            currentCost.UnitCost AS unitCost,
            currentCost.EffectiveDate AS costEffectiveDate,
            currentCost.RecipeId AS recipeId,
            currentCost.VersionNumber AS recipeVersion,
            currentCost.OutputUnit AS outputUnit
          FROM dbo.CostProducts cp

          OUTER APPLY (
            SELECT TOP (1)
              pcc.UnitCost,
              pcc.EffectiveDate,
              pcc.RecipeId,
              recipe.VersionNumber,
              recipe.OutputUnit
            FROM dbo.ProductCurrentCosts pcc
            INNER JOIN dbo.ProductRecipes recipe
              ON recipe.Id = pcc.RecipeId
             AND LOWER(LTRIM(RTRIM(ISNULL(recipe.ManufacturingType, '')))) = 'pizza'
            WHERE pcc.ProductId = cp.Id
              AND CAST(pcc.EffectiveDate AS DATE) <= @AsOfDate
            ORDER BY pcc.EffectiveDate DESC, pcc.Id DESC
          ) currentCost

          WHERE cp.IsActive = 1
            AND EXISTS (
              SELECT 1
              FROM dbo.ProductRecipes pizzaRecipe
              WHERE pizzaRecipe.ProductId = cp.Id
                AND LOWER(LTRIM(RTRIM(ISNULL(pizzaRecipe.ManufacturingType, '')))) = 'pizza'
            )
            AND currentCost.UnitCost IS NOT NULL
          ORDER BY cp.ProductName, cp.Id;
        `);

      if (!productsResult.recordset.length) {
        return res.status(404).json({
          success: false,
          message:
            "لا توجد مصنعات المنتجات المصنعه لها تكلفة تصنيع مسجلة في التاريخ المحدد.",
        });
      }

      const marginsResult = await pool
        .request()
        .input("AsOfDate", sql.Date, requestedDate).query(`
          SELECT
            pm.ProductId AS productId,
            pm.SellingCategory AS sellingCategory,
            pm.ProfitMargin AS profitMargin
          FROM dbo.ProductProfitMargins pm
          WHERE pm.StartDate <= @AsOfDate
            AND (
              pm.EndDate IS NULL
              OR pm.EndDate >= @AsOfDate
            )
            AND EXISTS (
              SELECT 1
              FROM dbo.ProductRecipes pizzaRecipe
              WHERE pizzaRecipe.ProductId = pm.ProductId
                AND LOWER(LTRIM(RTRIM(ISNULL(pizzaRecipe.ManufacturingType, '')))) = 'pizza'
            );
        `);

      const marginsByProduct = new Map();

      for (const margin of marginsResult.recordset) {
        const productId = Number(margin.productId);

        if (!marginsByProduct.has(productId)) {
          marginsByProduct.set(productId, {});
        }

        marginsByProduct.get(productId)[margin.sellingCategory] = Number(
          margin.profitMargin,
        );
      }

      const baseColumnCount = 6;
      const totalColumns = baseColumnCount + SELLING_CATEGORIES.length * 2;
      const rows = productsResult.recordset.map((product) => {
        const rawCost =
          product.unitCost === null || product.unitCost === undefined
            ? null
            : Number(product.unitCost);

        const cost =
          rawCost !== null && Number.isFinite(rawCost)
            ? Math.ceil(rawCost)
            : null;

        const productMargins =
          marginsByProduct.get(Number(product.productId)) || {};

        const row = [
          product.productCode ?? "",
          product.barcode ?? "",
          product.itemean ?? "",
          product.productName ?? "",
          cost,
          product.costEffectiveDate
            ? new Date(product.costEffectiveDate).toISOString().slice(0, 10)
            : "",
        ];

        for (const category of SELLING_CATEGORIES) {
          const margin = productMargins[category];

          const sellingPrice =
            cost === null || margin === undefined || !Number.isFinite(margin)
              ? null
              : Math.round(cost * (1 + margin / 100));

          row.push(
            margin === undefined || !Number.isFinite(margin) ? null : margin,
            sellingPrice,
          );
        }

        return row;
      });

      const workbook = await XlsxPopulate.fromBlankAsync();
      const sheet = workbook.sheet(0).name("تنفيذ بيع الالمنتجات المصنعه");

      // بيانات التقرير.
      sheet.cell("A1").value("تاريخ تنفيذ البيع");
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
        fontColor: "1F2937",
      });

      const baseHeaders = [
        "كود الصنف",
        "Barcode",
        "Itemean",
        "اسم الصنف",
        "تكلفة التصنيع",
        "تاريخ التكلفة",
      ];

      baseHeaders.forEach((header, index) => {
        const column = index + 1;
        sheet.cell(3, column).value(header);
        sheet.range(3, column, 4, column).merged(true);
      });

      SELLING_CATEGORIES.forEach((category, index) => {
        const marginColumn = baseColumnCount + 1 + index * 2;
        const sellingColumn = marginColumn + 1;

        sheet.range(3, marginColumn, 3, sellingColumn).merged(true);
        sheet.cell(3, marginColumn).value(category);
        sheet.cell(4, marginColumn).value("هامش الربح %");
        sheet.cell(4, sellingColumn).value("سعر البيع");
      });

      // إدراج البيانات بعد العناوين.
      sheet.cell(5, 1).value(rows);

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

      const firstDataRow = 5;
      const lastDataRow = firstDataRow + rows.length - 1;

      sheet.range(1, 1, 1, 2).style({
        horizontalAlignment: "center",
        verticalAlignment: "center",
      });

      sheet.row(1).height(30);
      sheet.row(3).height(30);
      sheet.row(4).height(28);

      if (rows.length) {
        sheet.range(firstDataRow, 1, lastDataRow, totalColumns).style({
          horizontalAlignment: "center",
          verticalAlignment: "center",
          wrapText: true,
          border: {
            style: "thin",
            color: "D9E2F3",
          },
        });

        sheet.range(firstDataRow, 5, lastDataRow, 5).style({
          numberFormat: "0.000",
          bold: true,
        });

        SELLING_CATEGORIES.forEach((category, index) => {
          const marginColumn = baseColumnCount + 1 + index * 2;
          const sellingColumn = marginColumn + 1;

          sheet
            .range(firstDataRow, marginColumn, lastDataRow, marginColumn)
            .style("numberFormat", '0.00"%"');

          sheet
            .range(firstDataRow, sellingColumn, lastDataRow, sellingColumn)
            .style("numberFormat", "0");
        });

        for (let row = firstDataRow; row <= lastDataRow; row += 1) {
          sheet.row(row).height(25);
        }
      }

      sheet.column(1).width(16);
      sheet.column(2).width(20);
      sheet.column(3).width(20);
      sheet.column(4).width(32);
      sheet.column(5).width(17);
      sheet.column(6).width(18);

      for (
        let column = baseColumnCount + 1;
        column <= totalColumns;
        column += 1
      ) {
        sheet.column(column).width(17);
      }

      sheet.freezePanes(4, 0);

      const buffer = await workbook.outputAsync();

      res.setHeader(
        "Content-Type",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      );
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="processedMeals-selling-execution-${requestedDate}.xlsx"`,
      );

      return res.send(Buffer.from(buffer));
    } catch (error) {
      console.error("[ProcessedMealsSellingPrices] Execute sale export error:", error);

      return res.status(500).json({
        success: false,
        message: "حدث خطأ أثناء تجهيز ملف تنفيذ بيع الالمنتجات المصنعه",
        error:
          process.env.NODE_ENV === "development" ? error.message : undefined,
      });
    }
  },
};

export default processedMealsManagementSellingExecutionController;
