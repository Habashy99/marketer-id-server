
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

// مقارنة تسجيلين واختيار الأحدث حسب التاريخ ثم BatchId.
const isNewerCost = (newCost, existingCost) => {
  if (!existingCost) return true;

  const newDate = new Date(newCost.CreatedAt).getTime();
  const existingDate = new Date(existingCost.CreatedAt).getTime();

  if (newDate !== existingDate) {
    return newDate > existingDate;
  }

  return Number(newCost.BatchId ?? 0) >=
    Number(existingCost.BatchId ?? 0);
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

// إنشاء ملف Excel: صف واحد لكل باركود، والفئات السبعة أعمدة ثابتة.
const createExcelFile = async ({
  rows,
  reportDate,
  cardCount,
}) => {
  const workbook = await XlsxPopulate.fromBlankAsync();

  const sheet = workbook.sheet(0);

  sheet.name("تغييرات أسعار البيع");

  const lastColumn = "M";

  // العنوان الرئيسي.
  sheet.range(`A1:${lastColumn}1`).merged(true);

  sheet.cell("A1").value(
    "تقرير تغييرات أسعار بيع الأسماك",
  );

  sheet.range(`A1:${lastColumn}1`).style({
    bold: true,
    fontSize: 17,
    fontFamily: "Arial",
    horizontalAlignment: "center",
    verticalAlignment: "center",
    fill: "1F4E78",
    fontColor: "FFFFFF",
  });

  sheet.row(1).height(35);

  // تاريخ التقرير.
  sheet.range(`A2:${lastColumn}2`).merged(true);

  sheet.cell("A2").value(
    `تاريخ التقرير: ${reportDate}`,
  );

  sheet.range(`A2:${lastColumn}2`).style({
    bold: true,
    fontSize: 12,
    fontFamily: "Arial",
    horizontalAlignment: "center",
    verticalAlignment: "center",
    fill: "D9EAF7",
    fontColor: "1F1F1F",
  });

  sheet.row(2).height(28);

  // ملخص التقرير.
  sheet.range(`A3:${lastColumn}3`).merged(true);

  sheet.cell("A3").value(
    `عدد الكارتات التي تم تسجيل تكلفتها اليوم: ${cardCount}     |     عدد الباركودات التي تغيّر سعرها: ${rows.length}`,
  );

  sheet.range(`A3:${lastColumn}3`).style({
    bold: true,
    fontSize: 11,
    fontFamily: "Arial",
    horizontalAlignment: "center",
    verticalAlignment: "center",
    fill: "EAF2F8",
    fontColor: "1F1F1F",
  });

  sheet.row(3).height(25);

  // عناوين الأعمدة.
  const headers = [
    "كارتة الصنف",
    "باركود الصنف",
    "اسم الصنف",
    "التكلفة",
    "سعر البيع الحالي",
    ...SELLING_CATEGORIES,
    "الملاحظات",
  ];

  const headerRow = 5;

  headers.forEach((header, index) => {
    sheet.cell(headerRow, index + 1).value(header);
  });

  const lastRow = headerRow + rows.length;

  sheet.range(`A${headerRow}:${lastColumn}${headerRow}`).style({
    bold: true,
    fontSize: 10,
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

  sheet.row(headerRow).height(34);

  // كتابة صف واحد لكل باركود.
  rows.forEach((row, index) => {
    const excelRow = headerRow + index + 1;

    const values = [
      row.Iteamean,
      row.Barcode,
      row.ItemName,
      formatNumber(row.CostPrice, 3),
      formatNumber(row.CurrentSellingPrice, 2),

      ...SELLING_CATEGORIES.map((category) =>
        row.PricesByCategory[category] == null
          ? ""
          : formatNumber(row.PricesByCategory[category], 2),
      ),

      cleanText(row.Notes),
    ];

    values.forEach((value, columnIndex) => {
      sheet.cell(excelRow, columnIndex + 1).value(value);
    });
  });

  if (rows.length) {
    sheet.range(
      `A${headerRow + 1}:${lastColumn}${lastRow}`,
    ).style({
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

    // تنسيق الصفوف بالتبادل.
    for (
      let row = headerRow + 1;
      row <= lastRow;
      row += 1
    ) {
      sheet.row(row).height(25);

      if ((row - headerRow) % 2 === 0) {
        sheet.range(`A${row}:${lastColumn}${row}`).style({
          fill: "F3F6FA",
        });
      }
    }

    // تمييز أعمدة أسعار البيع للفئات السبعة.
    sheet.range(
      `F${headerRow + 1}:L${lastRow}`,
    ).style({
      bold: true,
      fontColor: "008000",
      numberFormat: "#,##0.00",
    });

    // تنسيق التكلفة وسعر البيع الحالي.
    sheet.range(
      `D${headerRow + 1}:E${lastRow}`,
    ).style({
      numberFormat: "#,##0.00",
    });

    // تنسيق عمود الملاحظات.
    sheet.range(
      `M${headerRow + 1}:M${lastRow}`,
    ).style({
      horizontalAlignment: "right",
      verticalAlignment: "center",
      wrapText: true,
    });
  }

  // عرض الأعمدة.
  const columnWidths = {
    A: 16,
    B: 22,
    C: 30,
    D: 14,
    E: 17,
    F: 17,
    G: 17,
    H: 17,
    I: 19,
    J: 17,
    K: 17,
    L: 15,
    M: 35,
  };

  Object.entries(columnWidths).forEach(([column, width]) => {
    sheet.column(column).width(width);
  });

  // تثبيت بيانات الصنف أثناء التمرير.
  sheet.freezePanes(5, 3);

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
            ISNULL(bi.Notes, '') AS Notes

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
        const fishTypeCode = cleanText(
          row.FishTypeCode,
        ).toLowerCase();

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

        const newCost = {
          CostPrice: Number(row.NewCostPrice ?? 0),
          Notes: cleanText(row.Notes),
          CreatedAt: row.CreatedAt,
          BatchId: Number(row.BatchId),
          FishTypeCode: fishTypeCode,
        };

        if (isNewerCost(newCost, existingCost)) {
          typeCosts.set(barcode, newCost);
        }
      }

      // 3. معالجة كل كارتة وتجميع أسعار الفئات في صف واحد لكل باركود.
      const changedRowsMap = new Map();
      const processedCards = new Set();

      for (const [itemean, card] of cardsMap.entries()) {
        // الباركودات المسجلة مباشرة فقط، دون إضافة أي باركود مرتبط.
        const directCosts = new Map();

        for (const costMap of card.CostsByType.values()) {
          for (const [barcode, cost] of costMap.entries()) {
            const existing = directCosts.get(barcode);

            if (isNewerCost(cost, existing)) {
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

        const barcodeMap = new Map();

        for (const row of barcodeResult.recordset ?? []) {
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
            Notes: cleanText(directCost.Notes),
          });
        }

        if (!barcodeMap.size) {
          continue;
        }

        // 3.2 جلب هوامش الفئات السبعة للباركودات المسجلة مباشرة.
        const marginsResult = await pool
          .request()
          .input("itemean", sql.VarChar(13), itemean)
          .query(`
            SELECT
              LTRIM(RTRIM(m.Barcode)) AS Barcode,
              LTRIM(RTRIM(m.SellingCategory)) AS SellingCategory,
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

        let cardHasChanges = false;

        for (const margin of margins) {
          const barcode = cleanText(margin.Barcode);
          const barcodeData = barcodeMap.get(barcode);

          if (!barcodeData) {
            continue;
          }

          const category = cleanText(
            margin.SellingCategory,
          );

          if (!SELLING_CATEGORIES.includes(category)) {
            continue;
          }

          const roundingType = cleanText(
            margin.RoundingType || DEFAULT_ROUNDING_TYPE,
          ).toUpperCase();

          const costPrice = Number(
            barcodeData.CostPrice ?? 0,
          );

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

          // إنشاء صف واحد للباركود ثم تعبئة عمود كل فئة بسعرها المحسوب.
          const rowKey = `${itemean}::${barcode}`;

          if (!changedRowsMap.has(rowKey)) {
            changedRowsMap.set(rowKey, {
              Iteamean: itemean,
              Barcode: barcode,
              ItemName: barcodeData.ItemName,
              CostPrice: costPrice,
              CurrentSellingPrice: currentSellingPrice,
              PricesByCategory: {},
              HasAnyPriceChange: false,
              Notes: cleanText(barcodeData.Notes),
            });
          }

          const outputRow = changedRowsMap.get(rowKey);

          // الاحتفاظ بالملاحظة حتى لو كان الصف قد أُنشئ من قبل.
          if (!outputRow.Notes && barcodeData.Notes) {
            outputRow.Notes = cleanText(barcodeData.Notes);
          }

          outputRow.PricesByCategory[category] = newSellingPrice;

          // إدراج الباركود إذا تغيّر سعر فئة واحدة على الأقل.
          if (
            Math.abs(
              newSellingPrice - currentSellingPrice,
            ) >= 0.001
          ) {
            outputRow.HasAnyPriceChange = true;
            cardHasChanges = true;
          }
        }

        if (cardHasChanges) {
          processedCards.add(itemean);
        }
      }

      // حذف الباركودات التي لم يتغير سعرها في أي فئة.
      const changedRows = [
        ...changedRowsMap.values(),
      ].filter((row) => row.HasAnyPriceChange);

      // 4. لا توجد أسعار متغيرة.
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

      // 5. إنشاء ملف Excel واحد لكل الكارتات.
      const excelBuffer = await createExcelFile({
        rows: changedRows,
        reportDate,
        cardCount: cardsMap.size,
      });

      const fileName =
        `Fish_Selling_Prices_${reportDate.replaceAll("/", "-")}.xlsx`;

      // 6. إرسال الملف دون أي تعديل في قاعدة البيانات.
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
