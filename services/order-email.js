const nodemailer = require("nodemailer");
const ExcelJS = require("exceljs");
const escapeHtml = value => String(value).replace(/[&<>"']/g, c =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const createMailTransporter = () => {
  // Проверка наличия всех необходимых ENV переменных
  const requiredEnvVars = [
    "SMTP_HOST",
    "SMTP_PORT",
    "SMTP_USER",
    "SMTP_PASS",
    "EMAIL_FROM",
    "EMAIL_TO",
  ];

  const missingVars = requiredEnvVars.filter(
    (varName) => !process.env[varName]
  );

  if (missingVars.length > 0) {
    throw new Error(
      `Missing required environment variables: ${missingVars.join(", ")}`
    );
  }

  // Определяем secure на основе порта или ENV переменной
  const port = Number(process.env.SMTP_PORT);
  const secure = process.env.SMTP_SECURE === "true" || port === 465;

  return nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: port,
    secure: secure, // true для 465 (SSL), false для 587 (TLS/STARTTLS)
    auth: {
      user: process.env.SMTP_USER,
      pass: process.env.SMTP_PASS,
    },
    // Таймауты для предотвращения зависания
    connectionTimeout: 10000, // 10 секунд
    greetingTimeout: 10000,
    socketTimeout: 10000,
  });
};

/**
 * Генерация Excel (xlsx) файла с заказом
 * @param {Object} order - Объект заказа из БД
 * @param {Array} items - Сохранённый серверный снимок товаров и округлённых строк
 * @param {Number} totalPrice - Итоговая сумма
 * @param {Object} customerInfo - Информация о клиенте
 * @returns {Promise<Buffer>} - Buffer с xlsx файлом
 */
const generateOrderExcelFile = async (
  order,
  items,
  totalPrice,
  customerInfo
) => {
  try {
    // Создаем новую рабочую книгу Excel
    const workbook = new ExcelJS.Workbook();

    // Устанавливаем метаданные документа для лучшей идентификации
    workbook.creator = "Интернет-магазин";
    workbook.created = new Date();
    workbook.modified = new Date();

    // Добавляем лист с заказом
    const worksheet = workbook.addWorksheet(`Заказ №${order._id}`, {
      properties: {
        defaultRowHeight: 20,
      },
      pageSetup: {
        paperSize: 9, // A4
        orientation: "portrait",
        fitToPage: true,
        fitToWidth: 1,
        fitToHeight: 0,
      },
    });

    // Определяем колонки с заголовками и шириной
    // Структура соответствует приложенному скриншоту
    worksheet.columns = [
      { header: "№", key: "number", width: 5 },
      { header: "Артикул", key: "article", width: 15 },
      { header: "Товар", key: "name", width: 40 },
      { header: "Кол.", key: "quantity", width: 8 },
      { header: "Ед.", key: "unit", width: 8 },
      { header: "Цена", key: "price", width: 12 },
      { header: "Сумма", key: "sum", width: 15 },
    ];

    // Стилизация заголовков таблицы
    const headerRow = worksheet.getRow(1);
    headerRow.font = {
      name: "Arial",
      size: 11,
      bold: true,
    };
    headerRow.alignment = {
      vertical: "middle",
      horizontal: "center",
    };
    headerRow.fill = {
      type: "pattern",
      pattern: "solid",
      fgColor: { argb: "FFE0E0E0" }, // Светло-серый фон
    };
    headerRow.border = {
      top: { style: "thin" },
      left: { style: "thin" },
      bottom: { style: "thin" },
      right: { style: "thin" },
    };

    // Заполняем строки с товарами
    items.forEach((item, index) => {
      const itemTotal = item.lineTotal;

      const row = worksheet.addRow({
        number: index + 1,
        article: item.id,
        name: item.name,
        quantity: item.quantity,
        unit: item.unit || "", // Единица измерения - штуки
        price: item.price.toFixed(2),
        sum: itemTotal.toFixed(2),
      });

      // Стилизация строк с данными
      row.font = {
        name: "Arial",
        size: 10,
      };
      row.alignment = {
        vertical: "middle",
        horizontal: "left",
      };

      // Выравнивание для числовых колонок
      row.getCell("quantity").alignment = { horizontal: "center" };
      row.getCell("unit").alignment = { horizontal: "center" };
      row.getCell("price").alignment = { horizontal: "right" };
      row.getCell("sum").alignment = { horizontal: "right" };

      // Добавляем границы для всех ячеек
      row.eachCell((cell) => {
        cell.border = {
          top: { style: "thin" },
          left: { style: "thin" },
          bottom: { style: "thin" },
          right: { style: "thin" },
        };
      });
    });

    // Добавляем строку с итоговой суммой
    const lastRowNumber = worksheet.rowCount + 1;
    const totalRow = worksheet.getRow(lastRowNumber);

    // Объединяем ячейки для текста "Итого:"
    worksheet.mergeCells(`A${lastRowNumber}:F${lastRowNumber}`);

    totalRow.getCell(1).value = "Итого:";
    totalRow.getCell(1).alignment = {
      vertical: "middle",
      horizontal: "right",
    };
    totalRow.getCell(1).font = {
      name: "Arial",
      size: 12,
      bold: true,
    };

    // Итоговая сумма в последней колонке
    totalRow.getCell(7).value = totalPrice.toFixed(2);
    totalRow.getCell(7).alignment = {
      vertical: "middle",
      horizontal: "right",
    };
    totalRow.getCell(7).font = {
      name: "Arial",
      size: 12,
      bold: true,
      color: { argb: "FF008000" }, // Зеленый цвет
    };

    // Применяем границы к строке "Итого:"
    totalRow.eachCell({ includeEmpty: true }, (cell, colNumber) => {
      if (colNumber <= 7) {
        cell.border = {
          top: { style: "medium" },
          left: { style: "thin" },
          bottom: { style: "medium" },
          right: { style: "thin" },
        };
      }
    });

    // Добавляем информацию о клиенте в конец таблицы (после пустой строки)
    const infoStartRow = lastRowNumber + 2;

    worksheet.mergeCells(`A${infoStartRow}:G${infoStartRow}`);
    worksheet.getCell(`A${infoStartRow}`).value = "Информация о клиенте:";
    worksheet.getCell(`A${infoStartRow}`).font = {
      name: "Arial",
      size: 11,
      bold: true,
    };

    // Данные клиента
    const customerData = [
      { label: "Имя:", value: customerInfo.name },
      { label: "Телефон:", value: customerInfo.phone },
      { label: "Email:", value: customerInfo.email },
      { label: "Город:", value: customerInfo.city },
    ];

    // Добавляем комментарий, если он есть
    if (customerInfo.comment) {
      customerData.push({ label: "Комментарий:", value: customerInfo.comment });
    }

    // Добавляем время заказа
    customerData.push({
      label: "Время заказа:",
      value: new Date(order.createdAt).toLocaleString("ru-RU", {
        year: "numeric",
        month: "long",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      }),
    });

    // Заполняем информацию о клиенте
    customerData.forEach((data, index) => {
      const rowNum = infoStartRow + 1 + index;
      worksheet.mergeCells(`A${rowNum}:B${rowNum}`);
      worksheet.mergeCells(`C${rowNum}:G${rowNum}`);

      worksheet.getCell(`A${rowNum}`).value = data.label;
      worksheet.getCell(`A${rowNum}`).font = {
        name: "Arial",
        size: 10,
        bold: true,
      };

      worksheet.getCell(`C${rowNum}`).value = data.value;
      worksheet.getCell(`C${rowNum}`).font = {
        name: "Arial",
        size: 10,
      };
    });

    // Генерируем буфер с xlsx файлом
    // writeBuffer() возвращает Promise<Buffer>
    const buffer = await workbook.xlsx.writeBuffer();

    return buffer;
  } catch (error) {
    // Логируем ошибку и пробрасываем дальше для обработки в вызывающем коде
    console.error("Order notification operation failed");
    throw new Error(`Failed to generate Excel file: ${error.message}`);
  }
};



async function sendOrderEmail(order) {
  let transporter;
  try { transporter = createMailTransporter(); }
  catch { throw Object.assign(new Error('Notification configuration unavailable'), { notificationCode: 'SMTP_CONFIG' }); }
  try {
    const items = order.items.map(i => ({ ...i.product.toObject(), quantity: i.quantity,
      lineTotal: i.lineTotal, availability: i.availability }));
    const customer = order.customerInfo;
    let excelBuffer;
    try { excelBuffer = await generateOrderExcelFile(order, items, order.total, customer); }
    catch { throw Object.assign(new Error('Notification attachment unavailable'), { notificationCode: 'EXCEL_FAILED' }); }
    const text = [`Заказ №${order._id}`, ...['name', 'phone', 'email', 'city', 'comment'].map(k => `${k}: ${customer[k] || ''}`),
      ...items.map(i => `${i.id} ${i.name}: ${i.quantity} ${i.unit}, ${i.price} RUB, ${i.lineTotal} RUB (${i.availability})`),
      `Итого: ${order.total} RUB. Заявка без резервирования; наличие подтверждает менеджер.`].join('\n');
    const result = await transporter.sendMail({
      from: process.env.EMAIL_FROM, to: process.env.EMAIL_TO,
      subject: `Новый заказ №${order._id}`,
      messageId: `<order-${order._id}@store-notifications.local>`,
      text, html: `<pre>${escapeHtml(text)}</pre>`,
      attachments: [{ filename: `order-${order._id}.xlsx`, content: excelBuffer,
        contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }],
    });
    if (!result.accepted?.length || result.rejected?.length) throw new Error('SMTP recipient not accepted');
  } catch (error) {
    if (error.notificationCode === 'EXCEL_FAILED') throw error;
    throw Object.assign(new Error('Notification delivery unavailable'), { notificationCode: 'SMTP_FAILED' });
  } finally { transporter.close?.(); }
}
module.exports = { sendOrderEmail, generateOrderExcelFile };
