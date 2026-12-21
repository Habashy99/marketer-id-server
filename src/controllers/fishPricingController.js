
import {
  retailPoolPromise,
  sql,
} from "../config/db.js";

const cleanText = (value) => String(value ?? "").trim();

const parseRequestedCosts = (queryValue) => {
  const raw = Array.isArray(queryValue)
    ? queryValue.join(",")
    : String(queryValue ?? "");

  const values = raw
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);

  if (!values.length || values.length > 100) return null;

  const costs = values.map(Number);

  if (costs.some((value) => !Number.isFinite(value) || value < 0)) {
    return null;
  }

  return costs;
};

const priceKey = (value) => {
  const number = Number(value);
  return Number.isFinite(number) ? Math.round(number * 1000) : null;
};

const transactionTime = (value) => {
  if (value === null || value === undefined || value === "") {
    return Number.NEGATIVE_INFINITY;
  }

  const time = new Date(value).getTime();

  return Number.isNaN(time)
    ? Number.POSITIVE_INFINITY
    : time;
};

const compareOldestFirst = (left, right) => {
  const dateDifference =
    transactionTime(left.LastTransactionDate) -
    transactionTime(right.LastTransactionDate);

  if (dateDifference !== 0) return dateDifference;

  return cleanText(left.Barcode).localeCompare(
    cleanText(right.Barcode),
    "en",
    { numeric: true },
  );
};

const selectBarcodes = (requestedCosts, availableBarcodes) => {
  const remaining = [...availableBarcodes].sort(compareOldestFirst);
  const selectedByIndex = new Array(requestedCosts.length).fill(null);

  // Reserve all exact price matches before assigning fallback barcodes.
  requestedCosts.forEach((requestedCost, index) => {
    const wantedPrice = priceKey(requestedCost);

    const candidateIndex = remaining.findIndex(
      (row) => priceKey(row.CostPrice) === wantedPrice,
    );

    if (candidateIndex === -1) return;

    const [chosen] = remaining.splice(candidateIndex, 1);

    selectedByIndex[index] = {
      ...chosen,
      RequestedCost: requestedCost,
      SelectionType: "EXACT",
    };
  });

  requestedCosts.forEach((requestedCost, index) => {
    if (selectedByIndex[index]) return;

    remaining.sort(compareOldestFirst);

    const chosen = remaining.shift();

    if (chosen) {
      selectedByIndex[index] = {
        ...chosen,
        RequestedCost: requestedCost,
        SelectionType: "FALLBACK",
      };
    }
  });

  return {
    selected: selectedByIndex.filter(Boolean),

    missing: requestedCosts
      .map((cost, index) => ({
        cost,
        index: index + 1,
      }))
      .filter((item) => !selectedByIndex[item.index - 1]),

    availableCount: availableBarcodes.length,
    selectedCount: selectedByIndex.filter(Boolean).length,
  };
};

/* -------------------------------------------------------------------------- */
/* Retail: product and currently open barcodes                                */
/* -------------------------------------------------------------------------- */

const getProductAndBarcodes = async (itemean) => {
  const pool = await retailPoolPromise;

  const productResult = await pool
    .request()
    .input("itemean", sql.VarChar(13), itemean)
    .query(`
      SELECT TOP (1)
        LTRIM(RTRIM(i.itemean)) AS Iteamean,
        i.a_name AS ItemName
      FROM dbo.sys_item AS i
      WHERE LTRIM(RTRIM(i.itemean)) = @itemean;
    `);

  const product = productResult.recordset?.[0] ?? null;

  if (!product) {
    return {
      product: null,
      barcodes: [],
    };
  }

  const barcodeResult = await pool
    .request()
    .input("itemean", sql.VarChar(13), itemean)
    .query(`
      SELECT
        LTRIM(RTRIM(iu.itemean)) AS Iteamean,
        LTRIM(RTRIM(iu.barcode)) AS Barcode,
        iu.unit AS Unit,
        iu.entry_date AS BarcodeEntryDate,
        iu.transdate AS LastTransactionDate,
        iu.costprice AS CostPrice,
        iu.retailprice AS RetailPrice,
        iu.transid AS TransId
      FROM dbo.sys_item_units AS iu
      INNER JOIN dbo.sys_item_flags AS f
        ON LTRIM(RTRIM(f.itemean)) = LTRIM(RTRIM(iu.itemean))
        AND f.unit = iu.unit
        AND LTRIM(RTRIM(f.barcode)) = LTRIM(RTRIM(iu.barcode))
      WHERE LTRIM(RTRIM(iu.itemean)) = @itemean
        AND NULLIF(LTRIM(RTRIM(iu.barcode)), '') IS NOT NULL
        AND (iu.transid IS NULL OR iu.transid <> 9)
        AND f.f27 = 0
      ORDER BY
        CASE WHEN iu.transdate IS NULL THEN 0 ELSE 1 END,
        iu.transdate ASC,
        LTRIM(RTRIM(iu.barcode)) ASC;
    `);

  return {
    product,
    barcodes: barcodeResult.recordset ?? [],
  };
};

/* -------------------------------------------------------------------------- */
/* Retail: mapped whole-fish barcodes                                         */
/* -------------------------------------------------------------------------- */

const getMappedFullBarcodes = async (itemean) => {
  const pool = await retailPoolPromise;

  const result = await pool
    .request()
    .input("itemean", sql.VarChar(13), itemean)
    .query(`
      SELECT DISTINCT
        LTRIM(RTRIM(FullBarcode)) AS FullBarcode
      FROM dbo.FishBarcodeGroups
      WHERE LTRIM(RTRIM(Iteamean)) = @itemean
        AND NULLIF(LTRIM(RTRIM(FullBarcode)), '') IS NOT NULL;
    `);

  return (result.recordset ?? [])
    .map((row) => cleanText(row.FullBarcode))
    .filter(Boolean);
};

const getMappedFilletBarcodesByFull = async (itemean) => {
  const pool = await retailPoolPromise;

  const result = await pool
    .request()
    .input("itemean", sql.VarChar(13), itemean)
    .query(`
      SELECT
        LTRIM(RTRIM(g.FullBarcode)) AS FullBarcode,
        LTRIM(RTRIM(gi.FilletBarcode)) AS FilletBarcode
      FROM dbo.FishBarcodeGroups AS g
      INNER JOIN dbo.FishBarcodeGroupItems AS gi
        ON gi.GroupId = g.Id
      WHERE LTRIM(RTRIM(g.Iteamean)) = @itemean
        AND NULLIF(LTRIM(RTRIM(g.FullBarcode)), '') IS NOT NULL
        AND NULLIF(LTRIM(RTRIM(gi.FilletBarcode)), '') IS NOT NULL
      ORDER BY
        LTRIM(RTRIM(g.FullBarcode)),
        LTRIM(RTRIM(gi.FilletBarcode));
    `);

  const mapped = new Map();

  for (const row of result.recordset ?? []) {
    const fullBarcode = cleanText(row.FullBarcode);
    const filletBarcode = cleanText(row.FilletBarcode);

    if (!fullBarcode || !filletBarcode) continue;

    if (!mapped.has(fullBarcode)) mapped.set(fullBarcode, []);
    mapped.get(fullBarcode).push(filletBarcode);
  }

  return mapped;
};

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

const getFishTypeCode = async (itemean) => {
  const mappedFullBarcodes = await getMappedFullBarcodes(itemean);

  return {
    fishTypeCode: mappedFullBarcodes.length ? "whole" : "normal",
    mappedFullBarcodes,
  };
};

const fishPricingController = {
  /* ------------------------------------------------------------------------ */
  /* Cost selection                                                           */
  /* ------------------------------------------------------------------------ */

  getCostSelection: async (req, res) => {
    try {
      const itemean = cleanText(req.params.itemean);

      if (!/^\d{1,13}$/.test(itemean)) {
        return res.status(400).json({
          success: false,
          message: "رقم Iteamean غير صحيح.",
        });
      }

      const requestedCosts = parseRequestedCosts(req.query.costs);

      if (!requestedCosts) {
        return res.status(400).json({
          success: false,
          message:
            "قائمة التكاليف غير صحيحة. أدخل من 1 إلى 100 تكلفة رقمية غير سالبة.",
        });
      }

      const { product, barcodes } =
        await getProductAndBarcodes(itemean);

      if (!product) {
        return res.status(404).json({
          success: false,
          message: "لم يتم العثور على الصنف في قاعدة بيانات Retail.",
        });
      }

      const {
        fishTypeCode,
        mappedFullBarcodes,
      } = await getFishTypeCode(itemean);

      // وجود Mapping يعني أن الاختيار يكون من FullBarcode فقط.
      // عدم وجود Mapping يعني استخدام كل الباركودات المفتوحة.
      const availableBarcodes =
        fishTypeCode === "whole"
          ? barcodes.filter((row) =>
              mappedFullBarcodes.includes(cleanText(row.Barcode)),
            )
          : barcodes;

      const mappedFilletBarcodesByFull =
        fishTypeCode === "whole"
          ? await getMappedFilletBarcodesByFull(itemean)
          : new Map();

      const selection = selectBarcodes(
        requestedCosts,
        availableBarcodes,
      );

      selection.selected = selection.selected.map((row) => ({
        ...row,
        RetailPrice:
          row.RetailPrice ?? row.retailPrice ?? row.Retailprice ?? null,
        FilletBarcodes:
          mappedFilletBarcodesByFull.get(cleanText(row.Barcode)) ?? [],
      }));

      return res.json({
        success: true,

        fishTypeCode,

        item: {
          itemean: product.Iteamean,
          itemName: product.ItemName,
        },

        costSelection: {
          requestedCosts,
          ...selection,

          availableBarcodes: availableBarcodes.map((row) => ({
            barcode: row.Barcode,
            unit: row.Unit,
            entryDate: row.BarcodeEntryDate,
            transdate: row.LastTransactionDate,
            costPrice: row.CostPrice,
            retailPrice: row.RetailPrice ?? row.retailPrice ?? row.Retailprice ?? null,
            filletBarcodes:
              mappedFilletBarcodesByFull.get(cleanText(row.Barcode)) ?? [],
            transid: row.TransId,
          })),
        },
      });
    } catch (error) {
      console.error("getCostSelection error:", error);

      return res.status(500).json({
        success: false,
        message: "حدث خطأ أثناء البحث واختيار باركودات التكلفة.",
        error: error.message,
      });
    }
  },

  /* ------------------------------------------------------------------------ */
  /* Search cards with saved profit margins                                   */
  /* ------------------------------------------------------------------------ */

  searchMarginCards: async (req, res) => {
    try {
      const search = cleanText(req.query.search);

      if (search.length < 2) {
        return res.json({ success: true, cards: [] });
      }

      const pool = await retailPoolPromise;
      const result = await pool
        .request()
        .input("search", sql.NVarChar(200), `%${search}%`)
        .query(`
          SELECT TOP (50)
            LTRIM(RTRIM(m.Iteamean)) AS Iteamean,
            MAX(i.a_name) AS ItemName,
            MAX(m.CreatedAt) AS LastMarginDate,
            COUNT(DISTINCT m.Barcode) AS BarcodeCount
          FROM dbo.FishProfitMargins AS m
          LEFT JOIN dbo.sys_item AS i
            ON LTRIM(RTRIM(i.itemean)) = LTRIM(RTRIM(m.Iteamean))
          WHERE
            i.a_name LIKE @search
            OR LTRIM(RTRIM(m.Iteamean)) LIKE @search
          GROUP BY LTRIM(RTRIM(m.Iteamean))
          ORDER BY MAX(m.CreatedAt) DESC, LTRIM(RTRIM(m.Iteamean)) ASC;
        `);

      return res.json({
        success: true,
        cards: result.recordset ?? [],
      });
    } catch (error) {
      console.error("searchMarginCards error:", error);
      return res.status(500).json({
        success: false,
        message: "حدث خطأ أثناء البحث عن الكروت التي لها هوامش ربح محفوظة.",
        error: error.message,
      });
    }
  },

  /* ------------------------------------------------------------------------ */
  /* Cost cards                                                               */
  /* ------------------------------------------------------------------------ */

  getCostCards: async (req, res) => {
    try {
      const pool = await retailPoolPromise;

      const result = await pool.request().query(`
        WITH LatestBatches AS (
          SELECT
            b.Id AS BatchId,
            LTRIM(RTRIM(b.Iteamean)) AS Iteamean,
            b.CreatedAt,
            ROW_NUMBER() OVER (
              PARTITION BY LTRIM(RTRIM(b.Iteamean))
              ORDER BY b.CreatedAt DESC, b.Id DESC
            ) AS RowNum
          FROM dbo.FishCostBatches AS b
          INNER JOIN dbo.FishTypes AS ft
            ON ft.Id = b.FishTypeId
          WHERE ft.Code = 'normal'
        )
        SELECT
          lb.Iteamean,
          i.a_name AS ItemName,
          lb.BatchId,
          lb.CreatedAt AS LastCostDate
        FROM LatestBatches AS lb
        LEFT JOIN dbo.sys_item AS i
          ON LTRIM(RTRIM(i.itemean)) = lb.Iteamean
        WHERE lb.RowNum = 1
        ORDER BY lb.CreatedAt DESC, lb.BatchId DESC;
      `);

      return res.json({
        success: true,
        cards: result.recordset ?? [],
      });
    } catch (error) {
      console.error("getFishCostCards error:", error);

      return res.status(500).json({
        success: false,
        message: "حدث خطأ أثناء تحميل كروت الأسماك المسجلة.",
        error: error.message,
      });
    }
  },

  /* ------------------------------------------------------------------------ */
  /* Cost history                                                             */
  /* ------------------------------------------------------------------------ */

  getCostHistory: async (req, res) => {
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

      if (!["normal", "whole"].includes(fishTypeCode)) {
        return res.status(400).json({
          success: false,
          message: "نوع السمك غير صحيح.",
        });
      }

      const pool = await retailPoolPromise;

      const result = await pool
        .request()
        .input("itemean", sql.VarChar(13), itemean)
        .input("fishTypeCode", sql.VarChar(50), fishTypeCode)
        .query(`
          SELECT
            b.Id AS BatchId,
            b.Iteamean,
            b.EnteredByCode,
            b.CreatedAt AS BatchCreatedAt,
            bi.Id AS ItemId,
            bi.CostNumber,
            bi.Barcode,
            bi.OldCostPrice,
            bi.NewCostPrice,
            bi.SelectionType,
            bi.Notes,
            bi.CreatedAt AS ItemCreatedAt,
            mapped.FilletBarcodes
          FROM dbo.FishCostBatches AS b
          INNER JOIN dbo.FishTypes AS ft
            ON ft.Id = b.FishTypeId
          INNER JOIN dbo.FishCostBatchItems AS bi
            ON bi.BatchId = b.Id
          OUTER APPLY (
            SELECT
              STRING_AGG(LTRIM(RTRIM(gi.FilletBarcode)), ',')
                AS FilletBarcodes
            FROM dbo.FishBarcodeGroups AS g
            INNER JOIN dbo.FishBarcodeGroupItems AS gi
              ON gi.GroupId = g.Id
            WHERE LTRIM(RTRIM(g.Iteamean)) = LTRIM(RTRIM(b.Iteamean))
              AND LTRIM(RTRIM(g.FullBarcode)) = LTRIM(RTRIM(bi.Barcode))
          ) AS mapped
          WHERE LTRIM(RTRIM(b.Iteamean)) = @itemean
            AND ft.Code = @fishTypeCode
          ORDER BY
            b.CreatedAt DESC,
            b.Id DESC,
            bi.CostNumber ASC;
        `);

      const history = (result.recordset ?? []).map((row) => {
        const rawFilletBarcodes = row.FilletBarcodes;
        const filletBarcodes = Array.isArray(rawFilletBarcodes)
          ? rawFilletBarcodes
          : String(rawFilletBarcodes ?? "")
              .split(",")
              .map((barcode) => cleanText(barcode))
              .filter(Boolean);

        return {
          ...row,
          FilletBarcodes: [...new Set(filletBarcodes)],
        };
      });

      return res.json({
        success: true,
        itemean,
        fishTypeCode,
        history,
      });
    } catch (error) {
      console.error("get fish cost history error:", error);

      return res.status(500).json({
        success: false,
        message: "حدث خطأ أثناء جلب سجل تكاليف السمك.",
        error: error.message,
      });
    }
  },

  /* ------------------------------------------------------------------------ */
  /* Save cost batch                                                          */
  /* ------------------------------------------------------------------------ */

  saveCostBatch: async (req, res) => {
    const itemean = cleanText(req.body?.itemean);

    const selected = Array.isArray(req.body?.selected)
      ? req.body.selected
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
        message:
          "لم أتمكن من تحديد كود المستخدم من بيانات تسجيل الدخول. اربط كود الموظف في req.user داخل middleware.",
      });
    }

    if (!selected.length || selected.length > 100) {
      return res.status(400).json({
        success: false,
        message: "لا توجد تكاليف صالحة للحفظ.",
      });
    }

    const seenBarcodes = new Set();

    for (const row of selected) {
      const barcode = cleanText(
        row?.Barcode ?? row?.barcode,
      );

      const newCost = Number(
        row?.RequestedCost ?? row?.requestedCost,
      );

      if (
        !barcode ||
        !Number.isFinite(newCost) ||
        newCost < 0
      ) {
        return res.status(400).json({
          success: false,
          message: "بيانات أحد الباركودات أو الأسعار غير صحيحة.",
        });
      }

      const notes = cleanText(row?.Notes ?? row?.notes);

      if (notes.length > 500) {
        return res.status(400).json({
          success: false,
          message: `الملاحظات الخاصة بالباركود ${barcode} تجاوزت 500 حرف.`,
        });
      }

      if (seenBarcodes.has(barcode)) {
        return res.status(400).json({
          success: false,
          message: `الباركود ${barcode} مكرر في نفس الحفظ.`,
        });
      }

      seenBarcodes.add(barcode);
    }

    try {
      // إعادة التحقق من الـ Mapping والباركودات من قواعد البيانات
      // وقت الحفظ، وعدم الاعتماد على الأسعار المرسلة من الواجهة.
      const {
        fishTypeCode,
        mappedFullBarcodes,
      } = await getFishTypeCode(itemean);

      const { product, barcodes } =
        await getProductAndBarcodes(itemean);

      if (!product) {
        return res.status(404).json({
          success: false,
          message: "لم يتم العثور على الكارتة في قاعدة بيانات Retail.",
        });
      }

      const availableBarcodes =
        fishTypeCode === "whole"
          ? barcodes.filter((row) =>
              mappedFullBarcodes.includes(cleanText(row.Barcode)),
            )
          : barcodes;

      const availableByBarcode = new Map(
        availableBarcodes.map((row) => [
          cleanText(row.Barcode),
          row,
        ]),
      );

      for (const row of selected) {
        const barcode = cleanText(
          row?.Barcode ?? row?.barcode,
        );

        if (!availableByBarcode.has(barcode)) {
          return res.status(400).json({
            success: false,
            message:
              fishTypeCode === "whole"
                ? `الباركود ${barcode} غير مسجل ضمن باركودات السمكة الكاملة المفتوحة لهذه الكارتة.`
                : `الباركود ${barcode} غير متاح للبيع حاليًا أو لا يتبع هذه الكارتة.`,
          });
        }
      }

      const pool = await retailPoolPromise;
      const transaction = new sql.Transaction(pool);

      await transaction.begin();

      try {
        const typeResult = await new sql.Request(transaction)
          .input(
            "code",
            sql.VarChar(50),
            fishTypeCode,
          )
          .query(`
            SELECT TOP (1) Id
            FROM dbo.FishTypes
            WHERE Code = @code;
          `);

        const fishTypeId = typeResult.recordset?.[0]?.Id;

        if (!fishTypeId) {
          throw new Error(
            `نوع السمك ${fishTypeCode} غير موجود في dbo.FishTypes.`,
          );
        }

        const batchResult = await new sql.Request(transaction)
          .input("itemean", sql.VarChar(13), itemean)
          .input("fishTypeId", sql.Int, fishTypeId)
          .input(
            "enteredByCode",
            sql.NVarChar(50),
            enteredByCode,
          )
          .query(`
            INSERT INTO dbo.FishCostBatches
              (Iteamean, FishTypeId, EnteredByCode)
            OUTPUT INSERTED.Id
            VALUES
              (@itemean, @fishTypeId, @enteredByCode);
          `);

        const batchId = batchResult.recordset[0].Id;

        for (let index = 0; index < selected.length; index += 1) {
          const row = selected[index];

          const barcode = cleanText(
            row.Barcode ?? row.barcode,
          );

          const notes = cleanText(row.Notes ?? row.notes);
          const currentBarcode = availableByBarcode.get(barcode);

          const oldCostPrice = Number(currentBarcode.CostPrice);

          const newCostPrice = Number(
            row.RequestedCost ?? row.requestedCost,
          );

          if (!Number.isFinite(oldCostPrice) || oldCostPrice < 0) {
            throw new Error(
              `سعر التكلفة الحالي غير صالح للباركود ${barcode}.`,
            );
          }

          await new sql.Request(transaction)
            .input("batchId", sql.Int, batchId)
            .input("costNumber", sql.Int, index + 1)
            .input("barcode", sql.VarChar(50), barcode)
            .input(
              "oldCostPrice",
              sql.Decimal(18, 3),
              oldCostPrice,
            )
            .input(
              "newCostPrice",
              sql.Decimal(18, 3),
              newCostPrice,
            )
            .input(
              "selectionType",
              sql.VarChar(20),
              cleanText(
                row.SelectionType ?? row.selectionType,
              ) || null,
            )
            .input("notes", sql.NVarChar(500), notes || null)
            .query(`
              INSERT INTO dbo.FishCostBatchItems
                (
                  BatchId,
                  CostNumber,
                  Barcode,
                  OldCostPrice,
                  NewCostPrice,
                  SelectionType,
                  Notes
                )
              VALUES
                (
                  @batchId,
                  @costNumber,
                  @barcode,
                  @oldCostPrice,
                  @newCostPrice,
                  @selectionType,
                  @notes
                );
            `);
        }

        await transaction.commit();

        return res.status(201).json({
          success: true,
          message: "تم حفظ تكاليف السمك وملاحظاتها بنجاح.",
          batchId,
          fishTypeCode,
          savedCount: selected.length,
        });
      } catch (error) {
        try {
          await transaction.rollback();
        } catch (rollbackError) {
          console.error(
            "Fish cost batch rollback error:",
            rollbackError,
          );
        }

        throw error;
      }
    } catch (error) {
      console.error("saveCostBatch error:", error);

      return res.status(500).json({
        success: false,
        message: "حدث خطأ أثناء حفظ تكاليف السمك.",
        error: error.message,
      });
    }
  },

  /* ------------------------------------------------------------------------ */
  /* Delete complete cost batch                                               */
  /* ------------------------------------------------------------------------ */

  deleteCostBatch: async (req, res) => {
    const batchId = Number(req.params.batchId);

    if (!Number.isInteger(batchId) || batchId <= 0) {
      return res.status(400).json({
        success: false,
        message: "رقم الدفعة غير صحيح.",
      });
    }

    let transaction;

    try {
      const pool = await retailPoolPromise;
      transaction = new sql.Transaction(pool);
      await transaction.begin();

      try {
        const batchResult = await new sql.Request(transaction)
          .input("batchId", sql.Int, batchId)
          .query(`
            SELECT Id
            FROM dbo.FishCostBatches WITH (UPDLOCK, HOLDLOCK)
            WHERE Id = @batchId;
          `);

        if (!batchResult.recordset?.length) {
          await transaction.rollback();
          return res.status(404).json({
            success: false,
            message: "دفعة التكلفة غير موجودة.",
          });
        }

        await new sql.Request(transaction)
          .input("batchId", sql.Int, batchId)
          .query(`
            DELETE FROM dbo.FishCostBatchItems
            WHERE BatchId = @batchId;
          `);

        await new sql.Request(transaction)
          .input("batchId", sql.Int, batchId)
          .query(`
            DELETE FROM dbo.FishCostBatches
            WHERE Id = @batchId;
          `);

        await transaction.commit();
        return res.json({
          success: true,
          message: "تم حذف دفعة التكلفة بالكامل بنجاح.",
          batchId,
        });
      } catch (error) {
        try { await transaction.rollback(); } catch (rollbackError) {
          console.error("deleteCostBatch rollback error:", rollbackError);
        }
        throw error;
      }
    } catch (error) {
      console.error("deleteCostBatch error:", error);
      return res.status(500).json({
        success: false,
        message: "حدث خطأ أثناء حذف دفعة التكلفة.",
        error: error.message,
      });
    }
  },
};

export default fishPricingController;
