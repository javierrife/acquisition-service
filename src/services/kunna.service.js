// Zona horaria del edificio: todas las fechas se calculan en hora de Madrid,
// independientemente de la zona horaria de la máquina (en Docker es UTC)
const TIME_ZONE = 'Europe/Madrid';

// Tiempo máximo de espera a KUNNA (milisegundos)
const KUNNA_TIMEOUT_MS = 10000;

// Crea un Error con un código para que el controlador elija el status HTTP
function kunnaError(message, code) {

    const error = new Error(message);

    error.code = code;

    return error;
}

// Devuelve año, mes (1-12), día (1-31) y hora (0-23) de un instante en Madrid
function getMadridParts(date) {

    const formatter = new Intl.DateTimeFormat(
        'en-US',
        {
            timeZone: TIME_ZONE,
            year: 'numeric',
            month: 'numeric',
            day: 'numeric',
            hour: 'numeric',
            hourCycle: 'h23'
        }
    );

    const parts = {};

    for (const part of formatter.formatToParts(date)) {
        parts[part.type] = Number(part.value);
    }

    return {
        year: parts.year,
        month: parts.month,
        day: parts.day,
        hour: parts.hour
    };
}

// Instante (Date) correspondiente a las 00:00 en Madrid de un día dado.
// Date.UTC trabaja con fechas de calendario, así que sumar o restar días
// (day - 3, day + 1...) funciona aunque se cambie de mes o de año.
function madridMidnight(year, month, day) {

    // Medianoche en UTC de ese día
    const utcMidnight = Date.UTC(year, month - 1, day);

    // Diferencia entre Madrid y UTC en ese momento (+1h invierno, +2h verano)
    const madrid = getMadridParts(new Date(utcMidnight));

    const offset = Date.UTC(
        madrid.year,
        madrid.month - 1,
        madrid.day,
        madrid.hour
    ) - utcMidnight;

    return new Date(utcMidnight - offset);
}

// Fecha "YYYY-MM-DD" en hora de Madrid
function formatMadridDate(date) {

    const { year, month, day } = getMadridParts(date);

    return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

// Calcula la fecha objetivo y el rango de días que hay que pedir a KUNNA
function getTimeRange(now = new Date()) {

    const { year, month, day, hour } = getMadridParts(now);

    // A partir de las 23:00 se predice mañana; antes, hoy
    const targetDay = hour >= 23 ? day + 1 : day;

    // Fecha objetivo a las 00:00 (hora de Madrid)
    const predictionDate = madridMidnight(year, month, targetDay);

    // KUNNA trata 'end' como exclusivo: [target - 3, target) devuelve
    // exactamente los tres días anteriores a la fecha objetivo
    const start = madridMidnight(year, month, targetDay - 3);

    const end = predictionDate;

    return {
        predictionDate,
        start,
        end
    };
}

// Llama al endpoint de agregación de KUNNA y devuelve el JSON recibido
async function fetchKunna(start, end) {

    const { KUNNA_URL, KUNNA_ALIAS, TOKEN } = process.env;

    if (!KUNNA_URL || !KUNNA_ALIAS || !TOKEN) {
        throw new Error(
            'Faltan variables de entorno de KUNNA (KUNNA_URL, KUNNA_ALIAS o TOKEN)'
        );
    }

    // Suma del consumo por día (1440 minutos) del contador indicado
    const body = {
        time_range: {
            start: start.toISOString(),
            end: end.toISOString()
        },
        aggregation: {
            operations: 'sum',
            interval_minutes: 1440,
            group_by: 'device_id'
        },
        filters: [
            { field: 'device_id', values: [KUNNA_ALIAS] },
            { field: 'magnitude', values: ['electricityfacility'] }
        ],
        export_format: 'json'
    };

    let response;

    try {

        response = await fetch(
            KUNNA_URL,
            {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'x-token-open-api': TOKEN
                },
                body: JSON.stringify(body),
                // Cancela la petición si KUNNA tarda demasiado
                signal: AbortSignal.timeout(KUNNA_TIMEOUT_MS)
            }
        );

    } catch (error) {

        // AbortSignal.timeout() hace que fetch falle con un TimeoutError
        if (error.name === 'TimeoutError') {
            throw kunnaError(
                `KUNNA no ha respondido en ${KUNNA_TIMEOUT_MS} ms`,
                'KUNNA_TIMEOUT'
            );
        }

        // Error de red, DNS o certificados: no se ha podido conectar
        throw kunnaError(
            `No se ha podido conectar con KUNNA: ${error.cause?.code || error.message}`,
            'KUNNA_UNREACHABLE'
        );
    }

    if (!response.ok) {
        throw kunnaError(
            `KUNNA ha respondido con estado ${response.status}`,
            'KUNNA_BAD_STATUS'
        );
    }

    return await response.json();
}

// Transforma la respuesta de KUNNA en [{ timestamp, consumption }, ...]
// ordenada del día más reciente al más antiguo
function processMeasurements(data) {

    // Extraer los registros de la respuesta
    const records = data?.data?.records;

    if (!Array.isArray(records)) {
        throw kunnaError(
            'La respuesta de KUNNA no contiene data.records',
            'KUNNA_INVALID_RESULT'
        );
    }

    // Transformar los registros
    const measurements = records.map(record => ({
        timestamp: new Date(record.timestamp),
        consumption: record.value
    }));

    // Ordenar cronológicamente (más reciente primero);
    // restar dos Date da la diferencia en milisegundos
    measurements.sort(
        (a, b) => b.timestamp - a.timestamp
    );

    // Validar que tenemos los tres días necesarios: fecha válida y consumo numérico
    const validas = measurements.filter(
        m => !Number.isNaN(m.timestamp.getTime()) &&
            Number.isFinite(m.consumption)
    );

    if (validas.length < 3) {
        throw kunnaError(
            `KUNNA ha devuelto ${validas.length} días válidos y se necesitan 3`,
            'KUNNA_INVALID_RESULT'
        );
    }

    // Devolver las medidas procesadas (los tres días más recientes)
    return validas.slice(0, 3);
}

// Construye el vector de siete features en el orden del contrato
function buildFeatures(measurements, predictionDate) {

    const consumo_t = measurements[0].consumption;
    const consumo_t_1 = measurements[1].consumption;
    const consumo_t_2 = measurements[2].consumption;

    // Datos de la fecha objetivo (hora de Madrid)
    const { year, month, day, hour } = getMadridParts(predictionDate);

    // getUTCDay() da domingo = 0; Pandas usa lunes = 0
    const dia_semana = (new Date(Date.UTC(year, month - 1, day)).getUTCDay() + 6) % 7;

    return [
        consumo_t,
        consumo_t_1,
        consumo_t_2,
        hour,        // hora: 0-23
        dia_semana,  // lunes = 0 ... domingo = 6
        month,       // mes: 1-12
        day          // dia_mes: 1-31
    ];
}

// Adquiere de KUNNA y prepara una muestra completa para guardarla
async function acquireSample() {

    // TODO 1: Obtener los datos desde KUNNA.
    const timeRange = getTimeRange();

    console.log(
        'KUNNA rango pedido:',
        formatMadridDate(timeRange.start),
        '->',
        formatMadridDate(timeRange.end),
        '(exclusivo) | fecha objetivo:',
        formatMadridDate(timeRange.predictionDate)
    );

    const data = await fetchKunna(
        timeRange.start,
        timeRange.end
    );

    // TODO 2: Procesar los datos recibidos.
    const measurements = processMeasurements(data);

    console.log(
        'KUNNA measurements:',
        measurements.map(m => `${formatMadridDate(m.timestamp)}: ${m.consumption}`)
    );

    // TODO 3: Construir el vector de siete features.
    const features = buildFeatures(
        measurements,
        timeRange.predictionDate
    );

    console.log('Features:', features);

    // TODO 4: Devolver la muestra completa (datos para la persistencia)
    return {
        source: 'KUNNA',
        deviceId: process.env.KUNNA_ALIAS,
        magnitude: 'electricityfacility',
        metric: 'kWh',
        timeStart: timeRange.start,
        timeEnd: timeRange.end,
        predictionDate: timeRange.predictionDate,
        measurements: measurements,
        features: features,
        featureCount: features.length
    };
}

module.exports = {
    acquireSample,
    getTimeRange,
    processMeasurements,
    buildFeatures
};
