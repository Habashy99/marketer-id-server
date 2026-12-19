
import XlsxPopulate from "xlsx-populate";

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

const DEFAULT_ROUNDING_TYPE = "5";

const cleanText = (value) => String(value ?? "").trim();

const getTodayDateValue = () => {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Cairo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());

  const values = Object.fromEntries(
    parts.map((part) => [part.type, part.value]),
  );

  return `${values.year}-${values.month}-${values.day}`;
};

const getTodayDate = () =>
  new Intl.DateTimeFormat("en-GB", {
    timeZone: "Africa/Cairo",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  }).format(new Date());

const formatNumber = (value, decimals = 2) => {
  const number = Number(value ?? 0);

  return Number.isFinite(number)
    ? Number(number.toFixed(decimals))
    : 0;
};

// حساب سعر البيع حسب الهامش والتكلفة المضافة ونوع التقريب.
const calculateSellingPrice = (
  cost,
  marginPercentage,
  additionalAmount,
  roundingType,
) => {
  const costValue = Number(cost ?? 0);

  const calculatedPrice =
    costValue +
    (costValue * Number(marginPercentage ?? 0)) / 100 +
    Number(additionalAmount ?? 0);

  const rounding = cleanText(
    roundingType ?? DEFAULT_ROUNDING_TYPE,
  ).toUpperCase();

  if (rounding === "NONE") {
    return formatNumber(calculatedPrice, 2);
  }

  const roundingStep = rounding === "10" ? 10 : 5;

  return (
    Math.ceil((calculatedPrice - 1e-10) / roundingStep) *
    roundingStep
  );
};

// إنشاء ملف Excel واحد لجميع الكارتات.
const createExcelFile = async ({
  rows,
  reportDate,
  cardCount,
}) => {
  const workbook = await XlsxPopulate.fromBlankAsync();

  const sheet = workbook.sheet(0);

  sheet.name("تغييرات أسعار البيع");

  sheet.range("A1:J1").merged(true);

  sheet.cell("A1").value(
    "تقرير تغييرات أسعار بيع الأسماك",
  );

  sheet.range("A1:J1").style({
    bold: true,
    fontSize: 17,
    fontFamily: "Arial",
    horizontalAlignment: "center",
    verticalAlignment: "center",
    fill: "1F4E78",
    fontColor: "FFFFFF",
  });

  sheet.row(1).height(35);

  sheet.range("A2:J2").merged(true);

  sheet.cell("A2").value(
    `تاريخ التقرير: ${reportDate}`,
  );

  sheet.range("A2:J2").style({
    bold: true,
    fontSize: 12,
    fontFamily: "Arial",
    horizontalAlignment: "center",
    verticalAlignment: "center",
    fill: "D9EAF7",
    fontColor: "1F1F1F",
  });

  sheet.row(2).height(28);

  sheet.range("A3:J3").merged(true);

  sheet.cell("A3").value(
    `عدد الكارتات التي تم تسجيل تكلفتها اليوم: ${cardCount}     |     عدد تغييرات الأسعار: ${rows.length}`,
  );

  sheet.range("A3:J3").style({
    bold: true,
    fontSize: 11,
    fontFamily: "Arial",
    horizontalAlignment: "center",
    verticalAlignment: "center",
    fill: "EAF2F8",
    fontColor: "1F1F1F",
  });

  sheet.row(3).height(25);

  const headers = [
    "كارتة الصنف",
    "باركود الصنف",
    "اسم الصنف",
    "فئة البيع",
    "التكلفة",
    "البيع",
    "هامش الربح %",
    "التكلفة المضافة",
    "التقريب",
    "الملاحظات",
  ];

  const headerRow = 5;

  headers.forEach((header, index) => {
    sheet.cell(headerRow, index + 1).value(header);
  });

  sheet.range(`A${headerRow}:J${headerRow}`).style({
    bold: true,
    fontSize: 11,
    fontFamily: "Arial",
    horizontalAlignment: "center",
    verticalAlignment: "center",
    wrapText: true,
    fill: "4472C4",
    fontColor: "FFFFFF",
    border: {
      top: { style: "thin", color: "B4C6E7" },
      bottom: { style: "thin", color: "B4C6E7" },
      left: { style: "thin", color: "B4C6E7" },
      right: { style: "thin", color: "B4C6E7" },
    },
  });

  sheet.row(headerRow).height(32);

  const data = rows.map((row) => [
    row.Iteamean,
    row.Barcode,
    row.ItemName,
    row.SellingCategory,
    formatNumber(row.CostPrice, 3),
    formatNumber(row.NewSellingPrice, 2),
    formatNumber(row.MarginPercentage, 2),
    formatNumber(row.AdditionalAmount, 3),
    row.RoundingType === "NONE"
      ? "بدون تقريب"
      : `لأقرب ${row.RoundingType}`,
    row.Notes || "",
  ]);

  if (data.length) {
    const startRow = headerRow + 1;
    const endRow = startRow + data.length - 1;

    data.forEach((values, index) => {
      values.forEach((value, columnIndex) => {
        sheet.cell(startRow + index, columnIndex + 1).value(value);
      });
    });

    sheet.range(`A${startRow}:J${endRow}`).style({
      fontFamily: "Arial",
      fontSize: 10,
      horizontalAlignment: "center",
      verticalAlignment: "center",
      wrapText: true,
      border: {
        bottom: { style: "thin", color: "D9E2F3" },
        left: { style: "thin", color: "E2E2E2" },
        right: { style: "thin", color: "E2E2E2" },
      },
    });

    for (let row = startRow; row <= endRow; row += 1) {
      sheet.row(row).height(25);

      if ((row - startRow) % 2 === 1) {
        sheet.range(`A${row}:J${row}`).style({
          fill: "F3F6FA",
        });
      }
    }

    sheet.range(`F${startRow}:F${endRow}`).style({
      bold: true,
      fontColor: "008000",
      horizontalAlignment: "center",
    });

    sheet.range(`E${startRow}:F${endRow}`).style({
      numberFormat: "#,##0.00",
    });

    sheet.range(`G${startRow}:H${endRow}`).style({
      numberFormat: "#,##0.00",
    });
  }

  const columnWidths = {
    A: 16,
    B: 22,
    C: 30,
    D: 20,
    E: 15,
    F: 15,
    G: 16,
    H: 18,
    I: 16,
    J: 35,
  };

  Object.entries(columnWidths).forEach(([column, width]) => {
    sheet.column(column).width(width);
  });

  sheet.freezePanes(5, 1);

  return workbook.outputAsync();
};

const fishSellingExportController = {
  // تصدير تغييرات أسعار الباركودات المسجلة مباشرة في Batch اليوم فقط.
  exportChangedPrices: async (req, res) => {
    try {
      const pool = await retailPoolPromise;

      const today = getTodayDateValue();
      const reportDate = getTodayDate();

      // 1. جلب أحدث Batch لكل كارتة ولكل نوع سمك اليوم.
      const batchesResult = await pool
        .request()
        .input("today", sql.Date, today)
        .query(`
          WITH TodayBatches AS (
            SELECT
              b.Id AS BatchId,
              LTRIM(RTRIM(b.Iteamean)) AS Iteamean,
              b.FishTypeId,
              ft.Code AS FishTypeCode,
              b.CreatedAt,

              ROW_NUMBER() OVER (
                PARTITION BY b.Iteamean, b.FishTypeId
                ORDER BY b.CreatedAt DESC, b.Id DESC
              ) AS RowNumber

            FROM dbo.FishCostBatches AS b

            INNER JOIN dbo.FishTypes AS ft
              ON ft.Id = b.FishTypeId

            WHERE CAST(b.CreatedAt AS DATE) = @today
          )

          SELECT
            tb.BatchId,
            tb.Iteamean,
            tb.FishTypeId,
            tb.FishTypeCode,
            tb.CreatedAt,
            LTRIM(RTRIM(bi.Barcode)) AS Barcode,
            bi.NewCostPrice,
            bi.Notes

          FROM TodayBatches AS tb

          INNER JOIN dbo.FishCostBatchItems AS bi
            ON bi.BatchId = tb.BatchId

          WHERE tb.RowNumber = 1
            AND NULLIF(LTRIM(RTRIM(bi.Barcode)), '') IS NOT NULL

          ORDER BY
            tb.Iteamean,
            tb.FishTypeCode,
            tb.CreatedAt DESC,
            bi.Barcode;
        `);

      const batchRows = batchesResult.recordset ?? [];

      if (!batchRows.length) {
        return res.status(404).json({
          success: false,
          message: "لا توجد كارتات تم تسجيل تكلفتها اليوم.",
          reportDate,
          cardCount: 0,
          exportedCount: 0,
        });
      }

      // 2. تجميع الباركودات المسجلة مباشرة حسب الكارتة والنوع.
      const cardsMap = new Map();

      for (const row of batchRows) {
        const itemean = cleanText(row.Iteamean);
        const barcode = cleanText(row.Barcode);
        const fishTypeCode = cleanText(row.FishTypeCode).toLowerCase();

        if (!itemean || !barcode || !fishTypeCode) {
          continue;
        }

        if (!cardsMap.has(itemean)) {
          cardsMap.set(itemean, {
            Iteamean: itemean,
            CostsByType: new Map(),
          });
        }

        const card = cardsMap.get(itemean);

        if (!card.CostsByType.has(fishTypeCode)) {
          card.CostsByType.set(fishTypeCode, new Map());
        }

        const typeCosts = card.CostsByType.get(fishTypeCode);
        const existingCost = typeCosts.get(barcode);

        const currentDate = new Date(row.CreatedAt).getTime();

        const existingDate = existingCost
          ? new Date(existingCost.CreatedAt).getTime()
          : 0;

        if (!existingCost || currentDate >= existingDate) {
          typeCosts.set(barcode, {
            CostPrice: Number(row.NewCostPrice ?? 0),
            Notes: cleanText(row.Notes),
            CreatedAt: row.CreatedAt,
            BatchId: Number(row.BatchId),
            FishTypeCode: fishTypeCode,
          });
        }
      }

      // 3. معالجة كل كارتة.
      const changedRows = [];
      const processedCards = new Set();

      for (const [itemean, card] of cardsMap.entries()) {
        // الباركودات المسجلة مباشرة فقط، دون إضافة أي باركود مرتبط.
        const directCosts = new Map();

        for (const costMap of card.CostsByType.values()) {
          for (const [barcode, cost] of costMap.entries()) {
            const existing = directCosts.get(barcode);

            const currentDate = new Date(cost.CreatedAt).getTime();

            const existingDate = existing
              ? new Date(existing.CreatedAt).getTime()
              : 0;

            if (!existing || currentDate >= existingDate) {
              directCosts.set(barcode, cost);
            }
          }
        }

        if (!directCosts.size) {
          continue;
        }

        // 3.1 جلب بيانات الباركودات المسجلة فقط.
        const barcodeResult = await pool
          .request()
          .input("itemean", sql.VarChar(13), itemean)
          .query(`
            SELECT DISTINCT
              LTRIM(RTRIM(iu.itemean)) AS Iteamean,
              LTRIM(RTRIM(iu.barcode)) AS Barcode,

              ISNULL(
                NULLIF(LTRIM(RTRIM(si.a_name)), ''),
                LTRIM(RTRIM(iu.itemean))
              ) AS ItemName,

              CAST(
                ISNULL(iu.retailprice, 0)
                AS DECIMAL(18, 3)
              ) AS CurrentSellingPrice

            FROM dbo.sys_item_units AS iu

            INNER JOIN dbo.sys_item_flags AS f
              ON LTRIM(RTRIM(f.itemean)) = LTRIM(RTRIM(iu.itemean))
              AND f.unit = iu.unit
              AND LTRIM(RTRIM(f.barcode)) = LTRIM(RTRIM(iu.barcode))

            LEFT JOIN dbo.sys_item AS si
              ON LTRIM(RTRIM(si.itemean)) = LTRIM(RTRIM(iu.itemean))

            WHERE LTRIM(RTRIM(iu.itemean)) = @itemean
              AND NULLIF(LTRIM(RTRIM(iu.barcode)), '') IS NOT NULL
              AND (iu.transid IS NULL OR iu.transid <> 9)
              AND f.f27 = 0

            ORDER BY LTRIM(RTRIM(iu.barcode)) ASC;
          `);

        const allBarcodes = barcodeResult.recordset ?? [];

        // الاحتفاظ بالباركودات المسجلة مباشرة فقط.
        const barcodeMap = new Map();

        for (const row of allBarcodes) {
          const barcode = cleanText(row.Barcode);
          const directCost = directCosts.get(barcode);

          if (!directCost) {
            continue;
          }

          barcodeMap.set(barcode, {
            Iteamean: itemean,
            Barcode: barcode,
            ItemName: cleanText(row.ItemName),
            CurrentSellingPrice: Number(
              row.CurrentSellingPrice ?? 0,
            ),
            CostPrice: Number(directCost.CostPrice ?? 0),
            Notes: directCost.Notes,
          });
        }

        if (!barcodeMap.size) {
          continue;
        }

        // 3.2 جلب هوامش الربح للباركودات المسجلة مباشرة فقط.
        const marginsResult = await pool
          .request()
          .input("itemean", sql.VarChar(13), itemean)
          .query(`
            SELECT
              LTRIM(RTRIM(m.Barcode)) AS Barcode,
              m.SellingCategory,
              m.MarginPercentage,
              m.AdditionalAmount,
              ISNULL(m.RoundingType, '5') AS RoundingType

            FROM dbo.FishProfitMargins AS m

            INNER JOIN dbo.FishTypes AS ft
              ON ft.Id = m.FishTypeId

            WHERE LTRIM(RTRIM(m.Iteamean)) = @itemean
              AND ft.Code = 'normal';
          `);

        const margins = marginsResult.recordset ?? [];

        if (!margins.length) {
          continue;
        }

        // 4. حساب الأسعار للباركودات المسجلة مباشرة فقط.
        let cardHasChanges = false;

        for (const margin of margins) {
          const barcode = cleanText(margin.Barcode);

          const barcodeData = barcodeMap.get(barcode);

          if (!barcodeData) {
            continue;
          }

          const category = cleanText(margin.SellingCategory);

          if (!SELLING_CATEGORIES.includes(category)) {
            continue;
          }

          const roundingType = cleanText(
            margin.RoundingType || DEFAULT_ROUNDING_TYPE,
          ).toUpperCase();

          const costPrice = Number(barcodeData.CostPrice ?? 0);
          const marginPercentage = Number(
            margin.MarginPercentage ?? 0,
          );
          const additionalAmount = Number(
            margin.AdditionalAmount ?? 0,
          );
          const currentSellingPrice = Number(
            barcodeData.CurrentSellingPrice ?? 0,
          );

          const newSellingPrice = calculateSellingPrice(
            costPrice,
            marginPercentage,
            additionalAmount,
            roundingType,
          );

          // تجاهل الأسعار التي لم تتغير.
          if (
            Math.abs(newSellingPrice - currentSellingPrice) < 0.001
          ) {
            continue;
          }

          changedRows.push({
            Iteamean: itemean,
            Barcode: barcode,
            ItemName: barcodeData.ItemName,
            SellingCategory: category,
            CostPrice: costPrice,
            CurrentSellingPrice: currentSellingPrice,
            NewSellingPrice: newSellingPrice,
            MarginPercentage: marginPercentage,
            AdditionalAmount: additionalAmount,
            RoundingType: roundingType,
            Notes: barcodeData.Notes,
          });

          cardHasChanges = true;
        }

        if (cardHasChanges) {
          processedCards.add(itemean);
        }
      }

      // 5. لا توجد أسعار متغيرة.
      if (!changedRows.length) {
        return res.status(404).json({
          success: false,
          message:
            "لم يتم العثور على أسعار بيع متغيرة للباركودات المسجلة تكلفتها مباشرة اليوم.",
          reportDate,
          cardCount: cardsMap.size,
          processedCards: [...processedCards],
          exportedCount: 0,
        });
      }

      // 6. إنشاء ملف Excel واحد لكل الكارتات.
      const excelBuffer = await createExcelFile({
        rows: changedRows,
        reportDate,
        cardCount: cardsMap.size,
      });

      const fileName =
        `Fish_Selling_Prices_${reportDate.replaceAll("/", "-")}.xlsx`;

      // 7. إرسال الملف دون أي تعديل في قاعدة البيانات.
      res.setHeader(
        "Content-Type",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      );

      res.setHeader(
        "Content-Disposition",
        `attachment; filename="${fileName}"`,
      );

      res.setHeader(
        "Content-Length",
        excelBuffer.length,
      );

      return res.send(excelBuffer);
    } catch (error) {
      console.error(
        "Export fish selling prices error:",
        error,
      );

      return res.status(500).json({
        success: false,
        message: "حدث خطأ أثناء إنشاء ملف أسعار البيع.",
        error: error.message,
      });
    }
  },
};

export default fishSellingExportController;
