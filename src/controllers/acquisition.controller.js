const kunnaService = require(
    '../services/kunna.service'
);

const sampleService = require(
    '../services/sample.service'
);

function health(req, res) {

    res.status(200).json({
        status: 'ok',
        service: 'acquisition-service'
    });
}

async function createSample(req, res) {

    try {

        // Adquirir la muestra completa (medidas, fechas y features)
        const sampleData = await kunnaService.acquireSample();

        // Almacenar la muestra
        const sample = await sampleService.saveSample(sampleData);

        // Construir la respuesta según el contrato
        res.status(201).json({
            dataId: sample._id,
            features: sample.features,
            featureCount: sample.featureCount,
            createdAt: sample.createdAt
        });

    } catch (error) {

        // KUNNA no responde a tiempo → 504 Gateway Timeout
        if (error.code === 'KUNNA_TIMEOUT') {

            console.error(error.message);

            return res.status(504).json({
                message: error.message
            });
        }

        // Error o respuesta inválida de KUNNA → 502 Bad Gateway
        if (
            error.code === 'KUNNA_BAD_STATUS' ||
            error.code === 'KUNNA_INVALID_RESULT' ||
            error.code === 'KUNNA_UNREACHABLE'
        ) {

            console.error(error.message);

            return res.status(502).json({
                message: error.message
            });
        }

        if (error.code === 'NOT_IMPLEMENTED') {
            return res.status(501).json({
                message: error.message
            });
        }

        console.error(error);

        res.status(500).json({
            message: 'Internal server error'
        });
    }
}

module.exports = {
    health,
    createSample
};