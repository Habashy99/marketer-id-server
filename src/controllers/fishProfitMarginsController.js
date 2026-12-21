import { retailPoolPromise, sql } from "../config/db.js";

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

const OPEN_FOR_SALE_FILTER = `
  NULLIF(LTRIM(RTRIM(iu.barcode)), '') IS NOT NULL
  AND (iu.transid IS NULL OR iu.transid <> 9)
  AND f.f27 = 0
`;

const isValidNumber = (value) =>
  value !== null &&
  value !== undefined &&
  value !== "" &&
  Number.isFinite(Number(value));

const getBulkSummary = (recordset = []) => {
  const summary = recordset[0] ?? {};

  return {
    updatedRowsCount: Number(summary.UpdatedRowsCount ?? 0),
    updatedCardsCount: Number(summary.UpdatedCardsCount ?? 0),
    updatedBarcodesCount: Number(summary.UpdatedBarcodesCount ?? 0),
  };
};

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

      const itemResult = await retailPool
        .request()
        .input("itemean", sql.VarChar(13), itemean).query(`
          SELECT TOP (1)
            LTRIM(RTRIM(a_name)) AS ItemName
          FROM dbo.sys_item
          WHERE LTRIM(RTRIM(itemean)) = @itemean;
        `);

      const itemName = cleanText(itemResult.recordset?.[0]?.ItemName);

      const barcodeResult = await retailPool
        .request()
        .input("itemean", sql.VarChar(13), itemean).query(`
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

      const mappingResult = await retailPool
        .request()
        .input("itemean", sql.VarChar(13), itemean).query(`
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
          fullBarcodeByFillet.set(filletBarcode, fullBarcode);
        }
      }

      const batchResult = await retailPool
        .request()
        .input("itemean", sql.VarChar(13), itemean).query(`
    ;WITH LatestCosts AS (
      SELECT
        b.Id AS BatchId,
        LTRIM(RTRIM(b.Iteamean)) AS Iteamean,
        ft.Code AS FishTypeCode,
        LTRIM(RTRIM(bi.Barcode)) AS Barcode,
        bi.CostNumber,
        bi.OldCostPrice,
        bi.NewCostPrice,
        bi.SelectionType,
        bi.Notes,

        ROW_NUMBER() OVER (
          PARTITION BY LTRIM(RTRIM(bi.Barcode))
          ORDER BY
            b.Id DESC,
            bi.Id DESC
        ) AS RowNumber

      FROM dbo.FishCostBatches AS b

      INNER JOIN dbo.FishTypes AS ft
        ON ft.Id = b.FishTypeId

      INNER JOIN dbo.FishCostBatchItems AS bi
        ON bi.BatchId = b.Id

      WHERE LTRIM(RTRIM(b.Iteamean)) = @itemean
    )

    SELECT
      BatchId,
      Iteamean,
      FishTypeCode,
      Barcode,
      CostNumber,
      OldCostPrice,
      NewCostPrice,
      SelectionType,
      Notes

    FROM LatestCosts
    WHERE RowNumber = 1;
  `);

      const latestBatchCosts = new Map();

      for (const row of batchResult.recordset ?? []) {
        latestBatchCosts.set(cleanText(row.Barcode), row);
      }

      const retailCostResult = await retailPool
        .request()
        .input("itemean", sql.VarChar(13), itemean).query(`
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
          retailCosts.set(barcode, Number(row.CostPrice ?? 0));
        }
      }

      const enrichedBarcodes = barcodes.map((row) => {
        const barcode = cleanText(row.Barcode);

        const costBarcode = fullBarcodeByFillet.get(barcode) || barcode;

        const savedCost = latestBatchCosts.get(costBarcode);

        const retailCost = retailCosts.get(costBarcode) ?? 0;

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

      const fishTypeCode = cleanText(req.query.fishTypeCode || "normal");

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
        .input("fishTypeCode", sql.VarChar(50), fishTypeCode).query(`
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
  // معاينة التعديلات الجماعية
  //
  // operation=margin
  // fromMargin=30
  // toMargin=35
  //
  // operation=additional
  // category=القاهرة
  // newAmount=15
  // ------------------------------------------------------------

  getBulkMarginsPreview: async (req, res) => {
    try {
      const operation = cleanText(req.query.operation);
      const fishTypeCode = cleanText(req.query.fishTypeCode || "normal");

      if (!["margin", "additional"].includes(operation)) {
        return res.status(400).json({
          success: false,
          message: "نوع التعديل غير صحيح.",
        });
      }

      const pool = await retailPoolPromise;
      const request = pool
        .request()
        .input("fishTypeCode", sql.VarChar(50), fishTypeCode);

      let whereCondition = "";

      if (operation === "margin") {
        const fromMargin = req.query.fromMargin;

        if (!isValidNumber(fromMargin) || Number(fromMargin) < 0) {
          return res.status(400).json({
            success: false,
            message: "أدخل هامش الربح القديم بشكل صحيح.",
          });
        }

        request.input("fromMargin", sql.Decimal(9, 4), Number(fromMargin));

        whereCondition = "AND m.MarginPercentage = @fromMargin";
      }

      if (operation === "additional") {
        const category = cleanText(req.query.category);

        if (!SELLING_CATEGORIES.includes(category)) {
          return res.status(400).json({
            success: false,
            message: "فئة البيع غير صحيحة.",
          });
        }

        request.input("category", sql.NVarChar(100), category);

        whereCondition = "AND m.SellingCategory = @category";
      }

      const result = await request.query(`
        SELECT
          m.Id,
          LTRIM(RTRIM(m.Iteamean)) AS Iteamean,
          ISNULL(item.ItemName, N'بدون اسم') AS ItemName,
          LTRIM(RTRIM(m.Barcode)) AS Barcode,
          m.SellingCategory,
          m.MarginPercentage,
          m.AdditionalAmount,
          ISNULL(m.RoundingType, '5') AS RoundingType

        FROM dbo.FishProfitMargins AS m

        INNER JOIN dbo.FishTypes AS ft
          ON ft.Id = m.FishTypeId

        OUTER APPLY (
          SELECT TOP (1)
            LTRIM(RTRIM(si.a_name)) AS ItemName
          FROM dbo.sys_item AS si
          WHERE LTRIM(RTRIM(si.itemean)) =
                LTRIM(RTRIM(m.Iteamean))
        ) AS item

        WHERE ft.Code = @fishTypeCode
          ${whereCondition}

        ORDER BY
          m.Iteamean,
          m.Barcode,
          m.SellingCategory;
      `);

      const rows = result.recordset ?? [];
      const cardsMap = new Map();

      for (const row of rows) {
        const itemean = cleanText(row.Iteamean);

        if (!cardsMap.has(itemean)) {
          cardsMap.set(itemean, {
            itemean,
            itemName: cleanText(row.ItemName),
            margins: [],
          });
        }

        cardsMap.get(itemean).margins.push({
          id: row.Id,
          barcode: cleanText(row.Barcode),
          sellingCategory: cleanText(row.SellingCategory),
          marginPercentage: Number(row.MarginPercentage),
          additionalAmount: Number(row.AdditionalAmount ?? 0),
          roundingType: cleanText(row.RoundingType || "5"),
        });
      }

      const cards = Array.from(cardsMap.values());

      return res.json({
        success: true,
        operation,
        fishTypeCode,
        fromMargin:
          operation === "margin" ? Number(req.query.fromMargin) : null,
        cardsCount: cards.length,
        rowsCount: rows.length,
        cards,
      });
    } catch (error) {
      console.error("get bulk fish margins preview error:", error);

      return res.status(500).json({
        success: false,
        message: "حدث خطأ أثناء تحميل معاينة التعديلات.",
        error: error.message,
      });
    }
  },

  // ------------------------------------------------------------
  // تنفيذ التعديلات الجماعية
  //
  // تعديل الهامش:
  // {
  //   operation: "margin",
  //   fromMargin: 30,
  //   toMargin: 35
  // }
  //
  // تعديل مبلغ الفئة:
  // {
  //   operation: "additional",
  //   category: "القاهرة",
  //   newAmount: 15
  // }
  // ------------------------------------------------------------

  updateBulkMargins: async (req, res) => {
    let transaction;

    try {
      const operation = cleanText(req.body?.operation);
      const fishTypeCode = cleanText(req.body?.fishTypeCode || "normal");

      if (!["margin", "additional"].includes(operation)) {
        return res.status(400).json({
          success: false,
          message: "نوع التعديل غير صحيح.",
        });
      }

      if (operation === "margin") {
        const fromMargin = req.body?.fromMargin;
        const toMargin = req.body?.toMargin;

        if (
          !isValidNumber(fromMargin) ||
          !isValidNumber(toMargin) ||
          Number(fromMargin) < 0 ||
          Number(toMargin) < 0
        ) {
          return res.status(400).json({
            success: false,
            message: "أدخل الهامش القديم والجديد بشكل صحيح.",
          });
        }

        if (Number(fromMargin) === Number(toMargin)) {
          return res.status(400).json({
            success: false,
            message: "الهامش القديم والجديد متساويان.",
          });
        }
      }

      if (operation === "additional") {
        const category = cleanText(req.body?.category);
        const newAmount = req.body?.newAmount;

        if (!SELLING_CATEGORIES.includes(category)) {
          return res.status(400).json({
            success: false,
            message: "فئة البيع غير صحيحة.",
          });
        }

        if (!isValidNumber(newAmount) || Number(newAmount) < 0) {
          return res.status(400).json({
            success: false,
            message: "أدخل المبلغ الجديد بشكل صحيح.",
          });
        }
      }

      const pool = await retailPoolPromise;
      transaction = new sql.Transaction(pool);

      await transaction.begin();

      const request = new sql.Request(transaction).input(
        "fishTypeCode",
        sql.VarChar(50),
        fishTypeCode,
      );

      let updateQuery = "";

      if (operation === "margin") {
        request
          .input("fromMargin", sql.Decimal(9, 4), Number(req.body.fromMargin))
          .input("toMargin", sql.Decimal(9, 4), Number(req.body.toMargin));

        updateQuery = `
          UPDATE m
          SET
            m.MarginPercentage = @toMargin

          OUTPUT
            inserted.Iteamean,
            inserted.Barcode
          INTO @UpdatedRows (
            Iteamean,
            Barcode
          )

          FROM dbo.FishProfitMargins AS m

          INNER JOIN dbo.FishTypes AS ft
            ON ft.Id = m.FishTypeId

          WHERE ft.Code = @fishTypeCode
            AND m.MarginPercentage = @fromMargin;
        `;
      }

      if (operation === "additional") {
        request
          .input("category", sql.NVarChar(100), cleanText(req.body.category))
          .input("newAmount", sql.Decimal(18, 3), Number(req.body.newAmount));

        updateQuery = `
          UPDATE m
          SET
            m.AdditionalAmount = @newAmount

          OUTPUT
            inserted.Iteamean,
            inserted.Barcode
          INTO @UpdatedRows (
            Iteamean,
            Barcode
          )

          FROM dbo.FishProfitMargins AS m

          INNER JOIN dbo.FishTypes AS ft
            ON ft.Id = m.FishTypeId

          WHERE ft.Code = @fishTypeCode
            AND m.SellingCategory = @category;
        `;
      }

      const result = await request.query(`
        DECLARE @UpdatedRows TABLE (
          Iteamean VARCHAR(13),
          Barcode VARCHAR(50)
        );

        ${updateQuery}

        SELECT
          COUNT(*) AS UpdatedRowsCount,
          COUNT(DISTINCT Iteamean) AS UpdatedCardsCount,
          COUNT(DISTINCT CONCAT(Iteamean, '|', Barcode))
            AS UpdatedBarcodesCount

        FROM @UpdatedRows;
      `);

      await transaction.commit();

      const summary = getBulkSummary(result.recordset);

      const message =
        operation === "margin"
          ? `تم تعديل هامش الربح من ${Number(req.body.fromMargin)}% إلى ${Number(req.body.toMargin)}% بنجاح.`
          : `تم تعديل المبلغ الإضافي لفئة ${cleanText(req.body.category)} إلى ${Number(req.body.newAmount)} بنجاح.`;

      return res.json({
        success: true,
        message,
        operation,
        fishTypeCode,
        ...summary,
        ...(operation === "margin"
          ? {
              fromMargin: Number(req.body.fromMargin),
              toMargin: Number(req.body.toMargin),
            }
          : {
              category: cleanText(req.body.category),
              newAmount: Number(req.body.newAmount),
            }),
      });
    } catch (error) {
      if (transaction) {
        try {
          await transaction.rollback();
        } catch (rollbackError) {
          console.error("Bulk fish margins rollback error:", rollbackError);
        }
      }

      console.error("update bulk fish margins error:", error);

      return res.status(500).json({
        success: false,
        message: "حدث خطأ أثناء تنفيذ التعديل الجماعي.",
        error: error.message,
      });
    }
  },

  // ------------------------------------------------------------
  // حفظ هوامش الربح لكل باركود مفتوح للبيع ولكل فئة
  // ------------------------------------------------------------

  saveMargins: async (req, res) => {
    const itemean = cleanText(req.params.itemean);

    const fishTypeCode = cleanText(req.body?.fishTypeCode || "normal");

    const margins = Array.isArray(req.body?.margins) ? req.body.margins : [];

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

    let transaction;

    try {
      const pool = await retailPoolPromise;
      transaction = new sql.Transaction(pool);

      await transaction.begin();

      const typeResult = await new sql.Request(transaction).input(
        "code",
        sql.VarChar(50),
        fishTypeCode,
      ).query(`
          SELECT TOP (1) Id
          FROM dbo.FishTypes
          WHERE Code = @code;
        `);

      const fishTypeId = typeResult.recordset?.[0]?.Id;

      if (!fishTypeId) {
        throw new Error(`نوع السمك ${fishTypeCode} غير موجود.`);
      }

      const barcodeResult = await new sql.Request(transaction).input(
        "itemean",
        sql.VarChar(13),
        itemean,
      ).query(`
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
        (barcodeResult.recordset ?? []).map((row) => cleanText(row.Barcode)),
      );

      for (const row of margins) {
        const barcode = cleanText(row.barcode);

        if (!allowedBarcodes.has(barcode)) {
          throw new Error(
            `الباركود ${barcode} غير موجود ضمن باركودات البيع المفتوحة لهذه الكارتة.`,
          );
        }
      }

      for (const row of margins) {
        const roundingType = cleanText(
          row.roundingType ?? DEFAULT_ROUNDING_TYPE,
        );

        await new sql.Request(transaction)
          .input("itemean", sql.VarChar(13), itemean)
          .input("barcode", sql.VarChar(50), cleanText(row.barcode))
          .input("fishTypeId", sql.Int, fishTypeId)
          .input("category", sql.NVarChar(100), cleanText(row.sellingCategory))
          .input("margin", sql.Decimal(9, 4), Number(row.marginPercentage))
          .input(
            "additional",
            sql.Decimal(18, 3),
            Number(row.additionalAmount ?? 0),
          )
          .input("roundingType", sql.VarChar(10), roundingType)
          .input("enteredByCode", sql.NVarChar(50), enteredByCode).query(`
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
      if (transaction) {
        try {
          await transaction.rollback();
        } catch (rollbackError) {
          console.error("Fish margins rollback error:", rollbackError);
        }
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
