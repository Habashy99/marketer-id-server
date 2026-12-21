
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

// إنشاء ملف Excel.
const createExcelFile = async ({
  rows,
  reportDate,
  cardCount,
}) => {
  const workbook = await XlsxPopulate.fromBlankAsync();

  const sheet = workbook.sheet(0);

  sheet.name("تغييرات أسعار البيع");

  const lastColumn = "N";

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
    `عدد الكارتات التي تم تسجيل تكلفتها اليوم: ${cardCount}     |     عدد الباركودات المصدرة: ${rows.length}`,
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
    "باركود السمك الكامل",
    "باركود الجزل",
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

  // كتابة صف لكل باركود:
  // السمكة الكاملة في صف، وكل باركود جزل في صف مستقل تحتها.
  rows.forEach((row, index) => {
    const excelRow = headerRow + index + 1;

    const values = [
      row.Iteamean,
      row.FullBarcode,
      row.FilletBarcode || "",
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

    // تمييز صف الجزل.
    if (row.IsFillet) {
      sheet.range(`A${excelRow}:${lastColumn}${excelRow}`).style({
        fill: "FFF2CC",
      });
    }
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

    // تمييز أسعار الفئات السبعة.
    sheet.range(
      `G${headerRow + 1}:M${lastRow}`,
    ).style({
      bold: true,
      fontColor: "008000",
      numberFormat: "#,##0.00",
    });

    // تنسيق التكلفة وسعر البيع الحالي.
    sheet.range(
      `E${headerRow + 1}:F${lastRow}`,
    ).style({
      numberFormat: "#,##0.00",
    });

    // تنسيق عمود باركود الجزل.
    sheet.range(
      `C${headerRow + 1}:C${lastRow}`,
    ).style({
      horizontalAlignment: "center",
      verticalAlignment: "center",
      wrapText: true,
    });

    // تنسيق عمود الملاحظات.
    sheet.range(
      `N${headerRow + 1}:N${lastRow}`,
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
    C: 22,
    D: 30,
    E: 14,
    F: 17,
    G: 17,
    H: 17,
    I: 19,
    J: 17,
    K: 17,
    L: 17,
    M: 17,
    N: 35,
  };

  Object.entries(columnWidths).forEach(([column, width]) => {
    sheet.column(column).width(width);
  });

  sheet.freezePanes(5, 4);

  return workbook.outputAsync();
};

const fishSellingExportController = {
  // تصدير كل الباركودات المسجلة في دفعات اليوم،
  // مع إضافة باركودات الجزل المرتبطة بالسمك الكامل.
  exportChangedPrices: async (req, res) => {
    try {
      const pool = await retailPoolPromise;

      const today = getTodayDateValue();
      const reportDate = getTodayDate();

      // 1. جلب كل دفعات اليوم.
      // لا نستخدم ROW_NUMBER هنا حتى لا تختفي دفعة أقدم
      // إذا كان لها باركود مختلف عن الدفعة الأحدث.
      const batchesResult = await pool
        .request()
        .input("today", sql.Date, today)
        .query(`
          SELECT
            b.Id AS BatchId,
            LTRIM(RTRIM(b.Iteamean)) AS Iteamean,
            b.FishTypeId,
            ft.Code AS FishTypeCode,
            b.CreatedAt,
            LTRIM(RTRIM(bi.Barcode)) AS Barcode,
            bi.NewCostPrice,
            ISNULL(bi.Notes, '') AS Notes

          FROM dbo.FishCostBatches AS b

          INNER JOIN dbo.FishTypes AS ft
            ON ft.Id = b.FishTypeId

          INNER JOIN dbo.FishCostBatchItems AS bi
            ON bi.BatchId = b.Id

          WHERE CAST(b.CreatedAt AS DATE) = @today
            AND NULLIF(LTRIM(RTRIM(bi.Barcode)), '') IS NOT NULL

          ORDER BY
            b.CreatedAt DESC,
            b.Id DESC,
            b.Iteamean,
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

      // 2. تجميع التكلفة حسب الكارتة والنوع والباركود.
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
          RegisteredAt: row.CreatedAt,
          BatchId: Number(row.BatchId),
          FishTypeCode: fishTypeCode,
        };

        if (isNewerCost(newCost, existingCost)) {
          typeCosts.set(barcode, newCost);
        }
      }

      // 3. معالجة كل كارتة.
      const exportedRowsMap = new Map();
      const processedCards = new Set();

      for (const [itemean, card] of cardsMap.entries()) {
        // جمع أحدث تكلفة لكل باركود من كل أنواع السمك.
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

        // 3.1 تجهيز الباركودات المسجلة في دفعات التكلفة.
        const barcodeMap = new Map();

        for (const [barcode, directCost] of directCosts.entries()) {
          barcodeMap.set(barcode, {
            Iteamean: itemean,
            Barcode: barcode,
            FullBarcode: barcode,
            FilletBarcode: "",
            IsFillet: false,
            ItemName: itemean,
            CurrentSellingPrice: 0,
            CostPrice: Number(directCost.CostPrice ?? 0),
            Notes: cleanText(directCost.Notes),
            RegisteredAt: directCost.RegisteredAt ?? null,
            BatchId: directCost.BatchId,
          });
        }

        // 3.2 تحميل بيانات الباركودات من Retail.
        // لا نعتمد على هذا الاستعلام في تحديد الباركودات
        // التي تدخل التقرير؛ فهو لإحضار الاسم والسعر الحالي فقط.
        const barcodeResult = await pool
          .request()
          .input("itemean", sql.VarChar(13), itemean)
          .query(`
            WITH BarcodeUnits AS (
              SELECT
                LTRIM(RTRIM(iu.itemean)) AS Iteamean,
                LTRIM(RTRIM(iu.barcode)) AS Barcode,

                CAST(ISNULL(iu.retailprice, 0) AS DECIMAL(18, 3))
                  AS CurrentSellingPrice,

                NULLIF(LTRIM(RTRIM(iu.flavour)), '') AS Flavour,

                ROW_NUMBER() OVER (
                  PARTITION BY
                    LTRIM(RTRIM(iu.itemean)),
                    LTRIM(RTRIM(iu.barcode))
                  ORDER BY
                    iu.transdate DESC,
                    iu.unit DESC
                ) AS RowNumber

              FROM dbo.sys_item_units AS iu

              WHERE LTRIM(RTRIM(iu.itemean)) = @itemean
                AND NULLIF(LTRIM(RTRIM(iu.barcode)), '') IS NOT NULL
                AND (iu.transid IS NULL OR iu.transid <> 9)
            )

            SELECT
              bu.Iteamean,
              bu.Barcode,
              bu.Flavour,
              ISNULL(
                NULLIF(LTRIM(RTRIM(si.a_name)), ''),
                bu.Iteamean
              ) AS ItemName,
              bu.CurrentSellingPrice

            FROM BarcodeUnits AS bu

            LEFT JOIN dbo.sys_item AS si
              ON LTRIM(RTRIM(si.itemean)) = bu.Iteamean

            WHERE bu.RowNumber = 1

            ORDER BY bu.Barcode ASC;
          `);

        const retailBarcodeInfo = new Map();

        for (const row of barcodeResult.recordset ?? []) {
          const barcode = cleanText(row.Barcode);

          if (!barcode) continue;

          retailBarcodeInfo.set(barcode, {
            ItemName: cleanText(row.ItemName) || itemean,
            CurrentSellingPrice: Number(
              row.CurrentSellingPrice ?? 0,
            ),
            Flavour: cleanText(row.Flavour),
          });

          const barcodeData = barcodeMap.get(barcode);

          if (barcodeData) {
            barcodeData.ItemName =
              cleanText(row.ItemName) || itemean;

            barcodeData.CurrentSellingPrice = Number(
              row.CurrentSellingPrice ?? 0,
            );
          }
        }

        // 3.3 جلب ربط الجزل من Security DB.
        const mappingResult = await pool
          .request()
          .input("itemean", sql.VarChar(13), itemean)
          .query(`
            SELECT
              LTRIM(RTRIM(g.FullBarcode)) AS FullBarcode,
              LTRIM(RTRIM(i.FilletBarcode)) AS FilletBarcode

            FROM dbo.FishBarcodeGroups AS g

            INNER JOIN dbo.FishBarcodeGroupItems AS i
              ON i.GroupId = g.Id

            WHERE LTRIM(RTRIM(g.Iteamean)) = @itemean
              AND NULLIF(LTRIM(RTRIM(g.FullBarcode)), '') IS NOT NULL
              AND NULLIF(LTRIM(RTRIM(i.FilletBarcode)), '') IS NOT NULL;
          `);

        // المفتاح: باركود السمكة الكاملة.
        // القيمة: مجموعة باركودات الجزل التابعة لها.
        const filletBarcodesByFull = new Map();

        for (const mapping of mappingResult.recordset ?? []) {
          const fullBarcode = cleanText(mapping.FullBarcode);
          const filletBarcode = cleanText(mapping.FilletBarcode);

          if (!fullBarcode || !filletBarcode) {
            continue;
          }

          if (!filletBarcodesByFull.has(fullBarcode)) {
            filletBarcodesByFull.set(fullBarcode, new Set());
          }

          filletBarcodesByFull
            .get(fullBarcode)
            .add(filletBarcode);
        }

        // 3.4 تجهيز قائمة الباركودات التي سيتم حسابها.
        // السمكة الكاملة تستخدم تكلفتها المسجلة.
        // الجزل يرث تكلفة السمكة الكاملة المرتبطة به.
        const sellingBarcodes = new Map();

        for (const [fullBarcode, fullData] of barcodeMap.entries()) {
          sellingBarcodes.set(
            `${fullBarcode}::FULL`,
            {
              ...fullData,
              FullBarcode: fullBarcode,
              FilletBarcode: "",
              IsFillet: false,
              SellingBarcode: fullBarcode,
              CostPrice: Number(fullData.CostPrice ?? 0),
            },
          );

          const filletSet =
            filletBarcodesByFull.get(fullBarcode);

          if (!filletSet?.size) {
            continue;
          }

          const sortedFillets = [...filletSet].sort(
            (a, b) =>
              a.localeCompare(b, "en", {
                numeric: true,
              }),
          );

          for (const filletBarcode of sortedFillets) {
            const filletInfo =
              retailBarcodeInfo.get(filletBarcode);

            const filletName =
              filletInfo?.ItemName &&
              filletInfo.ItemName !== itemean
                ? filletInfo.ItemName
                : fullData.ItemName;

            sellingBarcodes.set(
              `${fullBarcode}::FILLET::${filletBarcode}`,
              {
                Iteamean: itemean,
                FullBarcode: fullBarcode,
                FilletBarcode: filletBarcode,
                SellingBarcode: filletBarcode,
                IsFillet: true,

                ItemName: `${filletName} - جزل`,

                CurrentSellingPrice: Number(
                  filletInfo?.CurrentSellingPrice ?? 0,
                ),

                // تكلفة الجزل = تكلفة السمكة الكاملة المرتبطة.
                CostPrice: Number(fullData.CostPrice ?? 0),

                // ملاحظات وتاريخ وتسجيل التكلفة من السمكة الكاملة.
                Notes: cleanText(fullData.Notes),
                RegisteredAt: fullData.RegisteredAt,
                BatchId: fullData.BatchId,
              },
            );
          }
        }

        // 3.5 جلب هوامش الربح لكل الباركودات.
        // يتم استخدام هامش الباركود نفسه، سواء كان كاملًا أو جزلًا.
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

        // تجميع الهوامش حسب الباركود.
        const marginsByBarcode = new Map();

        for (const margin of margins) {
          const barcode = cleanText(margin.Barcode);

          if (!barcode) continue;

          if (!marginsByBarcode.has(barcode)) {
            marginsByBarcode.set(barcode, []);
          }

          marginsByBarcode.get(barcode).push(margin);
        }

        let cardHasChanges = false;

        // 3.6 حساب سعر البيع لكل باركود مستقل.
        for (const entry of sellingBarcodes.values()) {
          const sellingBarcode = cleanText(
            entry.SellingBarcode,
          );

          const barcodeMargins =
            marginsByBarcode.get(sellingBarcode) ?? [];

          if (!barcodeMargins.length) {
            continue;
          }

          const costPrice = Number(entry.CostPrice ?? 0);

          const currentSellingPrice = Number(
            entry.CurrentSellingPrice ?? 0,
          );

          const rowKey = entry.IsFillet
            ? `${itemean}::${entry.FullBarcode}::FILLET::${entry.FilletBarcode}`
            : `${itemean}::${entry.FullBarcode}::FULL`;

          if (!exportedRowsMap.has(rowKey)) {
            exportedRowsMap.set(rowKey, {
              Iteamean: itemean,
              FullBarcode: entry.FullBarcode,
              FilletBarcode: entry.FilletBarcode,
              SellingBarcode: sellingBarcode,
              IsFillet: entry.IsFillet,

              ItemName: entry.ItemName,

              CostPrice: costPrice,
              CurrentSellingPrice: currentSellingPrice,

              PricesByCategory: {},
              HasAnyPriceChange: false,

              Notes: cleanText(entry.Notes),
              RegisteredAt: entry.RegisteredAt,
              BatchId: entry.BatchId,
            });
          }

          const outputRow = exportedRowsMap.get(rowKey);

          for (const margin of barcodeMargins) {
            const category = cleanText(
              margin.SellingCategory,
            );

            if (!SELLING_CATEGORIES.includes(category)) {
              continue;
            }

            const roundingType = cleanText(
              margin.RoundingType || DEFAULT_ROUNDING_TYPE,
            ).toUpperCase();

            const marginPercentage = Number(
              margin.MarginPercentage ?? 0,
            );

            const additionalAmount = Number(
              margin.AdditionalAmount ?? 0,
            );

            const newSellingPrice = calculateSellingPrice(
              costPrice,
              marginPercentage,
              additionalAmount,
              roundingType,
            );

            outputRow.PricesByCategory[category] =
              newSellingPrice;

            if (
              Math.abs(
                newSellingPrice - currentSellingPrice,
              ) >= 0.001
            ) {
              outputRow.HasAnyPriceChange = true;
              cardHasChanges = true;
            }
          }
        }

        if (cardHasChanges) {
          processedCards.add(itemean);
        }
      }

      // 4. ترتيب النتائج من أحدث تسجيل تكلفة إلى الأقدم.
      const changedRows = [
        ...exportedRowsMap.values(),
      ]
        // نُصدر كل باركود له هامش محفوظ حتى لو السعر مطابق.
        .filter(
          (row) =>
            Object.keys(row.PricesByCategory).length > 0,
        )
        .sort((a, b) => {
          const dateA = new Date(a.RegisteredAt).getTime();
          const dateB = new Date(b.RegisteredAt).getTime();

          const validDateA = Number.isFinite(dateA) ? dateA : 0;
          const validDateB = Number.isFinite(dateB) ? dateB : 0;

          if (validDateA !== validDateB) {
            return validDateB - validDateA;
          }

          const batchDifference =
            Number(b.BatchId ?? 0) - Number(a.BatchId ?? 0);

          if (batchDifference !== 0) {
            return batchDifference;
          }

          // السمكة الكاملة قبل الجزل المرتبط بها.
          if (a.FullBarcode !== b.FullBarcode) {
            return cleanText(a.FullBarcode).localeCompare(
              cleanText(b.FullBarcode),
              "en",
              { numeric: true },
            );
          }

          if (a.IsFillet !== b.IsFillet) {
            return a.IsFillet ? 1 : -1;
          }

          return cleanText(a.SellingBarcode).localeCompare(
            cleanText(b.SellingBarcode),
            "en",
            { numeric: true },
          );
        });

      if (!changedRows.length) {
        return res.status(404).json({
          success: false,
          message:
            "لم يتم العثور على باركودات لها هوامش ربح محفوظة ضمن دفعات اليوم.",
          reportDate,
          cardCount: cardsMap.size,
          processedCards: [...processedCards],
          exportedCount: 0,
        });
      }

      // 5. إنشاء ملف Excel.
      const excelBuffer = await createExcelFile({
        rows: changedRows,
        reportDate,
        cardCount: cardsMap.size,
      });

      const fileName =
        `Fish_Selling_Prices_${reportDate.replaceAll("/", "-")}.xlsx`;

      // 6. إرسال الملف دون تعديل قاعدة البيانات.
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
