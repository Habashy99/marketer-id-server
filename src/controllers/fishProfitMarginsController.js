
import {
  retailPoolPromise,
  sql,
} from "../config/db.js";

const SELLING_CATEGORIES = [
  "الإسكندرية",
  "القاهرة",
  "المنصورة",
  "الساحل الشمالي",
  "الغردقة",
  "الجيزة",
  "أسيوط",
];

const ROUNDING_TYPES = ["5", "10", "NONE"];

const DEFAULT_ROUNDING_TYPE = "5";

const cleanText = (value) => String(value ?? "").trim();

const getEnteredByCode = (req) => {
  const user = req.user ?? req.auth ?? {};

  return cleanText(
    user.code ??
      user.userCode ??
      user.employeeCode ??
      user.enteredByCode ??
      req.userCode ??
      "",
  );
};

// شروط الباركود المفتوح للبيع في Retail
const OPEN_FOR_SALE_FILTER = `
  NULLIF(LTRIM(RTRIM(iu.barcode)), '') IS NOT NULL
  AND (iu.transid IS NULL OR iu.transid <> 9)
  AND f.f27 = 0
`;

const fishProfitMarginsController = {
  // ------------------------------------------------------------
  // جلب كل الباركودات المفتوحة للبيع للكارتة واسم الصنف
  // ------------------------------------------------------------

  getAllBarcodes: async (req, res) => {
    try {
      const itemean = cleanText(req.params.itemean);

      if (!/^\d{1,13}$/.test(itemean)) {
        return res.status(400).json({
          success: false,
          message: "رقم الكارتة غير صحيح.",
        });
      }

      const retailPool = await retailPoolPromise;

      // 1. جلب اسم الصنف من جدول الأصناف.

      const itemResult = await retailPool
        .request()
        .input("itemean", sql.VarChar(13), itemean)
        .query(`
          SELECT TOP (1)
            LTRIM(RTRIM(a_name)) AS ItemName

          FROM dbo.sys_item

          WHERE LTRIM(RTRIM(itemean)) = @itemean;
        `);

      const itemName = cleanText(
        itemResult.recordset?.[0]?.ItemName,
      );

      // 2. جلب الباركودات المفتوحة للبيع وأسعارها من Retail.

      const barcodeResult = await retailPool
        .request()
        .input("itemean", sql.VarChar(13), itemean)
        .query(`
          SELECT DISTINCT
            LTRIM(RTRIM(iu.itemean)) AS Iteamean,
            LTRIM(RTRIM(iu.barcode)) AS Barcode,
            iu.unit AS Unit,
            NULLIF(LTRIM(RTRIM(iu.flavour)), '') AS Flavour,

            CAST(ISNULL(iu.costprice, 0) AS DECIMAL(18, 3))
              AS CostPrice,

            CAST(ISNULL(iu.retailprice, 0) AS DECIMAL(18, 3))
              AS RetailPrice,

            iu.entry_date AS EntryDate,
            iu.transdate AS LastTransactionDate,
            iu.transid AS TransId

          FROM dbo.sys_item_units AS iu

          INNER JOIN dbo.sys_item_flags AS f
            ON LTRIM(RTRIM(f.itemean)) = LTRIM(RTRIM(iu.itemean))
            AND f.unit = iu.unit
            AND LTRIM(RTRIM(f.barcode)) = LTRIM(RTRIM(iu.barcode))

          WHERE LTRIM(RTRIM(iu.itemean)) = @itemean
            AND ${OPEN_FOR_SALE_FILTER}

          ORDER BY LTRIM(RTRIM(iu.barcode)) ASC;
        `);

      const barcodes = barcodeResult.recordset ?? [];

      if (!barcodes.length) {
        return res.json({
          success: true,
          itemean,
          item: {
            ItemName: itemName,
          },
          itemName,
          count: 0,
          barcodes: [],
        });
      }

      // 3. تحميل ربط الجزل بالسمكة الكاملة من Retail DB.

      const mappingResult = await retailPool
        .request()
        .input("itemean", sql.VarChar(13), itemean)
        .query(`
          SELECT
            LTRIM(RTRIM(g.FullBarcode)) AS FullBarcode,
            LTRIM(RTRIM(i.FilletBarcode)) AS FilletBarcode

          FROM dbo.FishBarcodeGroups AS g

          INNER JOIN dbo.FishBarcodeGroupItems AS i
            ON i.GroupId = g.Id

          WHERE LTRIM(RTRIM(g.Iteamean)) = @itemean;
        `);

      const fullBarcodeByFillet = new Map();

      for (const row of mappingResult.recordset ?? []) {
        const filletBarcode = cleanText(row.FilletBarcode);
        const fullBarcode = cleanText(row.FullBarcode);

        if (filletBarcode && fullBarcode) {
          fullBarcodeByFillet.set(
            filletBarcode,
            fullBarcode,
          );
        }
      }

      // 4. تحميل أحدث دفعة تكاليف للسمك الكامل.
      // تشمل الملاحظات الخاصة بكل باركود.

      const batchResult = await retailPool
        .request()
        .input("itemean", sql.VarChar(13), itemean)
        .query(`
          SELECT
            b.Id AS BatchId,
            bi.Barcode,
            bi.CostNumber,
            bi.OldCostPrice,
            bi.NewCostPrice,
            bi.SelectionType,
            bi.Notes

          FROM dbo.FishCostBatches AS b

          INNER JOIN dbo.FishTypes AS ft
            ON ft.Id = b.FishTypeId

          INNER JOIN dbo.FishCostBatchItems AS bi
            ON bi.BatchId = b.Id

          WHERE b.Iteamean = @itemean
            AND ft.Code = 'whole'
            AND b.Id = (
              SELECT MAX(b2.Id)

              FROM dbo.FishCostBatches AS b2

              INNER JOIN dbo.FishTypes AS ft2
                ON ft2.Id = b2.FishTypeId

              WHERE b2.Iteamean = @itemean
                AND ft2.Code = 'whole'
            );
        `);

      const latestBatchCosts = new Map();

      for (const row of batchResult.recordset ?? []) {
        latestBatchCosts.set(cleanText(row.Barcode), row);
      }

      // 5. تحميل أسعار تكلفة Retail للسمك الكامل.
      // تستخدم فقط كقيمة احتياطية للتكلفة.

      const retailCostResult = await retailPool
        .request()
        .input("itemean", sql.VarChar(13), itemean)
        .query(`
          SELECT
            LTRIM(RTRIM(iu.barcode)) AS Barcode,
            iu.costprice AS CostPrice,
            iu.entry_date AS EntryDate

          FROM dbo.sys_item_units AS iu

          WHERE LTRIM(RTRIM(iu.itemean)) = @itemean
            AND NULLIF(LTRIM(RTRIM(iu.barcode)), '') IS NOT NULL

          ORDER BY iu.entry_date DESC;
        `);

      const retailCosts = new Map();

      for (const row of retailCostResult.recordset ?? []) {
        const barcode = cleanText(row.Barcode);

        if (!retailCosts.has(barcode)) {
          retailCosts.set(
            barcode,
            Number(row.CostPrice ?? 0),
          );
        }
      }

      // 6. ربط كل باركود بالسمكة الكاملة وإرجاع الأسعار.

      const enrichedBarcodes = barcodes.map((row) => {
        const barcode = cleanText(row.Barcode);

        const costBarcode =
          fullBarcodeByFillet.get(barcode) || barcode;

        const savedCost = latestBatchCosts.get(costBarcode);

        const retailCost =
          retailCosts.get(costBarcode) ?? 0;

        const oldRetailPrice = Number(row.RetailPrice ?? 0);

        const oldCostPrice = savedCost
          ? Number(savedCost.OldCostPrice ?? 0)
          : retailCost;

        const approvedCostPrice = savedCost
          ? Number(savedCost.NewCostPrice ?? 0)
          : retailCost;

        return {
          ...row,

          Barcode: barcode,

          CostBarcode: costBarcode,

          RetailPrice: oldRetailPrice,

          OldCostPrice: oldCostPrice,

          ApprovedCostPrice: approvedCostPrice,

          CostNumber: savedCost?.CostNumber ?? null,

          CostBatchId: savedCost?.BatchId ?? null,

          SelectionType: savedCost?.SelectionType ?? null,

          Notes: savedCost?.Notes ?? null,
        };
      });

      return res.json({
        success: true,
        itemean,
        item: {
          ItemName: itemName,
        },
        itemName,
        count: enrichedBarcodes.length,
        barcodes: enrichedBarcodes,
      });
    } catch (error) {
      console.error("get fish open sale barcodes error:", error);

      return res.status(500).json({
        success: false,
        message: "حدث خطأ أثناء جلب باركودات البيع المفتوحة.",
        error: error.message,
      });
    }
  },

  // ------------------------------------------------------------
  // تحميل هوامش الربح المحفوظة حسب الكارتة والباركود
  // ------------------------------------------------------------

  getMargins: async (req, res) => {
    try {
      const itemean = cleanText(req.params.itemean);

      const fishTypeCode = cleanText(
        req.query.fishTypeCode || "normal",
      );

      if (!/^\d{1,13}$/.test(itemean)) {
        return res.status(400).json({
          success: false,
          message: "رقم الكارتة غير صحيح.",
        });
      }

      const pool = await retailPoolPromise;

      const result = await pool
        .request()
        .input("itemean", sql.VarChar(13), itemean)
        .input("fishTypeCode", sql.VarChar(50), fishTypeCode)
        .query(`
          SELECT
            m.Id,
            m.Iteamean,
            m.Barcode,
            ft.Code AS FishTypeCode,
            m.SellingCategory,
            m.MarginPercentage,
            m.AdditionalAmount,
            ISNULL(m.RoundingType, '5') AS RoundingType,
            m.EnteredByCode,
            m.CreatedAt

          FROM dbo.FishProfitMargins AS m

          INNER JOIN dbo.FishTypes AS ft
            ON ft.Id = m.FishTypeId

          WHERE m.Iteamean = @itemean
            AND ft.Code = @fishTypeCode

          ORDER BY m.Barcode, m.SellingCategory;
        `);

      return res.json({
        success: true,
        itemean,
        fishTypeCode,
        categories: SELLING_CATEGORIES,
        roundingTypes: ROUNDING_TYPES,
        defaultRoundingType: DEFAULT_ROUNDING_TYPE,
        margins: result.recordset ?? [],
      });
    } catch (error) {
      console.error("get fish profit margins error:", error);

      return res.status(500).json({
        success: false,
        message: "حدث خطأ أثناء جلب هوامش الربح.",
        error: error.message,
      });
    }
  },

  // ------------------------------------------------------------
  // حفظ هوامش الربح لكل باركود مفتوح للبيع ولكل فئة
  // ------------------------------------------------------------

  saveMargins: async (req, res) => {
    const itemean = cleanText(req.params.itemean);

    const fishTypeCode = cleanText(
      req.body?.fishTypeCode || "normal",
    );

    const margins = Array.isArray(req.body?.margins)
      ? req.body.margins
      : [];

    const enteredByCode = getEnteredByCode(req);

    if (!/^\d{1,13}$/.test(itemean)) {
      return res.status(400).json({
        success: false,
        message: "رقم الكارتة غير صحيح.",
      });
    }

    if (!enteredByCode) {
      return res.status(401).json({
        success: false,
        message: "لم أتمكن من تحديد كود المستخدم.",
      });
    }

    if (!margins.length || margins.length > 1000) {
      return res.status(400).json({
        success: false,
        message: "بيانات الهوامش غير صحيحة.",
      });
    }

    const seen = new Set();

    for (const row of margins) {
      const barcode = cleanText(row?.barcode);
      const category = cleanText(row?.sellingCategory);

      const margin = Number(row?.marginPercentage);
      const additional = Number(row?.additionalAmount ?? 0);

      // القيمة الافتراضية لأقرب 5.
      const roundingType = cleanText(
        row?.roundingType ?? DEFAULT_ROUNDING_TYPE,
      );

      if (!barcode || barcode.length > 50) {
        return res.status(400).json({
          success: false,
          message: "الباركود غير صحيح.",
        });
      }

      if (!SELLING_CATEGORIES.includes(category)) {
        return res.status(400).json({
          success: false,
          message: `فئة البيع غير صحيحة: ${category}`,
        });
      }

      const key = `${barcode}::${category}`;

      if (seen.has(key)) {
        return res.status(400).json({
          success: false,
          message: `يوجد تكرار للباركود ${barcode} في فئة ${category}.`,
        });
      }

      if (
        !Number.isFinite(margin) ||
        margin < 0 ||
        !Number.isFinite(additional) ||
        additional < 0
      ) {
        return res.status(400).json({
          success: false,
          message: `قيم الهامش أو المبلغ الإضافي غير صحيحة للباركود ${barcode}.`,
        });
      }

      if (!ROUNDING_TYPES.includes(roundingType)) {
        return res.status(400).json({
          success: false,
          message: `نوع التقريب غير صحيح للباركود ${barcode} في فئة ${category}.`,
        });
      }

      seen.add(key);
    }

    const pool = await retailPoolPromise;
    const transaction = new sql.Transaction(pool);

    try {
      await transaction.begin();

      const typeResult = await new sql.Request(transaction)
        .input("code", sql.VarChar(50), fishTypeCode)
        .query(`
          SELECT TOP (1) Id
          FROM dbo.FishTypes
          WHERE Code = @code;
        `);

      const fishTypeId = typeResult.recordset?.[0]?.Id;

      if (!fishTypeId) {
        throw new Error(
          `نوع السمك ${fishTypeCode} غير موجود.`,
        );
      }

      // التحقق من أن كل الباركودات مفتوحة للبيع في Retail.

      const barcodeResult = await new sql.Request(transaction)
        .input("itemean", sql.VarChar(13), itemean)
        .query(`
          SELECT DISTINCT
            LTRIM(RTRIM(iu.barcode)) AS Barcode

          FROM dbo.sys_item_units AS iu

          INNER JOIN dbo.sys_item_flags AS f
            ON LTRIM(RTRIM(f.itemean)) = LTRIM(RTRIM(iu.itemean))
            AND f.unit = iu.unit
            AND LTRIM(RTRIM(f.barcode)) = LTRIM(RTRIM(iu.barcode))

          WHERE LTRIM(RTRIM(iu.itemean)) = @itemean
            AND ${OPEN_FOR_SALE_FILTER};
        `);

      const allowedBarcodes = new Set(
        (barcodeResult.recordset ?? []).map((row) =>
          cleanText(row.Barcode),
        ),
      );

      for (const row of margins) {
        const barcode = cleanText(row.barcode);

        if (!allowedBarcodes.has(barcode)) {
          throw new Error(
            `الباركود ${barcode} غير موجود ضمن باركودات البيع المفتوحة لهذه الكارتة.`,
          );
        }
      }

      // حفظ أو تحديث الهامش ونوع التقريب لكل باركود وفئة بيع.

      for (const row of margins) {
        const roundingType = cleanText(
          row.roundingType ?? DEFAULT_ROUNDING_TYPE,
        );

        await new sql.Request(transaction)
          .input("itemean", sql.VarChar(13), itemean)
          .input("barcode", sql.VarChar(50), cleanText(row.barcode))
          .input("fishTypeId", sql.Int, fishTypeId)
          .input(
            "category",
            sql.NVarChar(100),
            cleanText(row.sellingCategory),
          )
          .input(
            "margin",
            sql.Decimal(9, 4),
            Number(row.marginPercentage),
          )
          .input(
            "additional",
            sql.Decimal(18, 3),
            Number(row.additionalAmount ?? 0),
          )
          .input(
            "roundingType",
            sql.VarChar(10),
            roundingType,
          )
          .input(
            "enteredByCode",
            sql.NVarChar(50),
            enteredByCode,
          )
          .query(`
            UPDATE dbo.FishProfitMargins
            SET
              FishTypeId = @fishTypeId,
              MarginPercentage = @margin,
              AdditionalAmount = @additional,
              RoundingType = @roundingType,
              EnteredByCode = @enteredByCode,
              CreatedAt = SYSDATETIME()

            WHERE Iteamean = @itemean
              AND Barcode = @barcode
              AND SellingCategory = @category;

            IF @@ROWCOUNT = 0
            BEGIN
              INSERT INTO dbo.FishProfitMargins (
                Iteamean,
                Barcode,
                FishTypeId,
                SellingCategory,
                MarginPercentage,
                AdditionalAmount,
                RoundingType,
                EnteredByCode
              )
              VALUES (
                @itemean,
                @barcode,
                @fishTypeId,
                @category,
                @margin,
                @additional,
                @roundingType,
                @enteredByCode
              );
            END;
          `);
      }

      await transaction.commit();

      return res.json({
        success: true,
        message: "تم حفظ هوامش الربح ونوع التقريب لكل باركود بنجاح.",
        savedCount: margins.length,
      });
    } catch (error) {
      try {
        await transaction.rollback();
      } catch (rollbackError) {
        console.error(
          "Fish margins rollback error:",
          rollbackError,
        );
      }

      console.error("save fish profit margins error:", error);

      return res.status(500).json({
        success: false,
        message: "حدث خطأ أثناء حفظ هوامش الربح.",
        error: error.message,
      });
    }
  },
};

export default fishProfitMarginsController;
