/**
 * spruthub2wb — MQTT-мост Sprut.hub -> Wiren Board
 * Автор: Дмитрий Батюшин (@red_ik) | https://batyushin.ru
 * Репозиторий: https://github.com/Batyushin/spruthub2wb
 */

const fs = require('fs');
const mqtt = require('mqtt');

const CONFIG_PATH = process.env.CONFIG_PATH || '/etc/spruthub2wb.conf';
const BROKER_URL = process.env.MQTT_BROKER || 'mqtt://127.0.0.1:1883';

// Таблица транслитерации для системных ID топиков WB
const TRANSLIT_MAP = {
    'а': 'a', 'б': 'b', 'в': 'v', 'г': 'g', 'д': 'd', 'е': 'e', 'ё': 'yo',
    'ж': 'zh', 'з': 'z', 'и': 'i', 'й': 'y', 'к': 'k', 'л': 'l', 'м': 'm',
    'н': 'n', 'о': 'o', 'п': 'p', 'р': 'r', 'с': 's', 'т': 't', 'у': 'u',
    'ф': 'f', 'х': 'kh', 'ц': 'ts', 'ч': 'ch', 'ш': 'sh', 'щ': 'shch',
    'ъ': '', 'ы': 'y', 'ь': '', 'э': 'e', 'ю': 'yu', 'я': 'ya'
};

function slugify(text) {
    if (!text) return 'device';
    return String(text)
        .toLowerCase()
        .split('')
        .map(char => TRANSLIT_MAP[char] !== undefined ? TRANSLIT_MAP[char] : char)
        .join('')
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '') || 'device';
}

// Системные сервисы HomeKit (пропускаем)
const IGNORED_SERVICES = new Set([
    'AccessoryInformation',
    'C_AccessoryExtInfo',
    'ProtocolInformation',
    'HAPProtocolInformation'
]);

// Служебные характеристики HomeKit (пропускаем)
const IGNORED_CHAR_TYPES = new Set([
    'Name',
    'Identify',
    'Manufacturer',
    'Model',
    'SerialNumber',
    'FirmwareRevision',
    'HardwareRevision',
    'ConfiguredName',
    'ServiceLabelIndex',
    'ServiceLabelNamespace'
]);

let config = {
    base_topic: '',
    auto_discover: true,
    devices: []
};

const accessories = {};
const publishedDevices = {};
const commandMap = {};

let saveConfigTimer = null;
let ignoreNextWatch = false;

function loadConfig() {
    try {
        if (fs.existsSync(CONFIG_PATH)) {
            const raw = fs.readFileSync(CONFIG_PATH, 'utf8');
            const parsed = JSON.parse(raw);
            config.base_topic = parsed.base_topic || '';
            config.auto_discover = parsed.auto_discover !== false;
            config.devices = Array.isArray(parsed.devices) ? parsed.devices : [];
            console.log(`[CONFIG] Загружен конфиг. Базовый топик: "${config.base_topic}", устройств в списке: ${config.devices.length}`);
        }
    } catch (e) {
        console.error('[CONFIG] Ошибка чтения конфига:', e.message);
    }
}

function scheduleSaveConfig() {
    if (saveConfigTimer) clearTimeout(saveConfigTimer);
    saveConfigTimer = setTimeout(() => {
        try {
            config.devices.sort((a, b) => Number(a.id) - Number(b.id));
            ignoreNextWatch = true;
            fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2), 'utf8');
            setTimeout(() => { ignoreNextWatch = false; }, 1000);
            console.log(`[CONFIG] Список обнаруженных устройств обновлен (${config.devices.length} шт.)`);
        } catch (e) {
            console.error('[CONFIG] Ошибка записи конфига:', e.message);
        }
    }, 3000);
}

loadConfig();

const client = mqtt.connect(BROKER_URL, {
    clientId: 'spruthub2wb-' + Math.random().toString(16).slice(2, 8),
    clean: true,
    reconnectPeriod: 3000
});

client.on('connect', () => {
    console.log('[MQTT] Подключено к брокеру Wiren Board');
    subscribeToSprut();
});

function subscribeToSprut() {
    if (config.base_topic) {
        client.subscribe(`${config.base_topic}/accessories/#`);
        console.log(`[MQTT] Подписка на ${config.base_topic}/accessories/#`);
    } else {
        client.subscribe('+/accessories/+');
        console.log('[MQTT] Базовый топик не задан, ищем Sprut.hub-* автоматически...');
    }
}

client.on('message', (topic, payloadBuf) => {
    const payload = payloadBuf.toString();

    // Автоопределение базового топика Sprut.hub
    if (!config.base_topic && topic.startsWith('Sprut.hub-') && topic.includes('/accessories/')) {
        const detectedBase = topic.split('/')[0];
        config.base_topic = detectedBase;
        console.log(`[DISCOVERY] Обнаружен Sprut.hub: ${detectedBase}`);
        client.unsubscribe('+/accessories/+');
        client.subscribe(`${detectedBase}/accessories/#`);
        scheduleSaveConfig();
        return;
    }

    if (!config.base_topic || !topic.startsWith(config.base_topic + '/accessories/')) return;

    const rel = topic.slice((config.base_topic + '/accessories/').length);
    const parts = rel.split('/');

    const accId = parts[0];
    if (!accId || isNaN(Number(accId))) return;

    if (!accessories[accId]) {
        accessories[accId] = { id: accId, name: `Аксессуар ${accId}`, services: {} };
    }
    const acc = accessories[accId];

    // 1. Имя аксессуара: .../accessories/<accId>
    if (parts.length === 1) {
        if (payload && payload.trim()) {
            acc.name = payload.trim();
            syncDiscoveryList(acc);
            if (isAccessoryEnabled(accId)) {
                rebuildVirtualDevice(accId);
            }
        }
        return;
    }

    const srvId = parts[1];
    if (!acc.services[srvId]) {
        acc.services[srvId] = { id: srvId, type: '', name: '', chars: {} };
    }
    const srv = acc.services[srvId];

    // 2. Тип сервиса: .../accessories/<accId>/<srvId>
    if (parts.length === 2) {
        srv.type = payload.trim();
        return;
    }

    const charId = parts[2];
    if (!srv.chars[charId]) {
        srv.chars[charId] = { id: charId, value: undefined, meta: {} };
    }
    const charObj = srv.chars[charId];

    // 3. Значение характеристики: .../accessories/<accId>/<srvId>/<charId>
    if (parts.length === 3) {
        charObj.value = payload;

        if (charObj.meta.type === 'Name' && payload.trim()) {
            srv.name = payload.trim();
        }

        if (isAccessoryEnabled(accId)) {
            const pub = publishedDevices[accId];
            if (pub && pub.charToControl && pub.charToControl[`${srvId}_${charId}`]) {
                const ctrlInfo = pub.charToControl[`${srvId}_${charId}`];
                const wbVal = formatValueForWb(payload, ctrlInfo);
                client.publish(`/devices/${pub.wbDeviceId}/controls/${ctrlInfo.wbControlId}`, String(wbVal), { retain: true });
            } else {
                scheduleRebuild(accId);
            }
        }
        return;
    }

    // 4. Метаданные характеристики: .../accessories/<accId>/<srvId>/<charId>/<metaKey>
    if (parts.length === 4) {
        const metaKey = parts[3];
        if (metaKey === 'set') return;

        charObj.meta[metaKey] = payload;

        if (metaKey === 'type' && payload === 'Name' && charObj.value) {
            srv.name = String(charObj.value).trim();
        }

        if (isAccessoryEnabled(accId)) {
            scheduleRebuild(accId);
        }
    }
});

// Обработка команд из интерфейса / правил Wiren Board -> в Sprut.hub
client.on('message', (topic, payloadBuf) => {
    if (!topic.startsWith('/devices/sh_') || !topic.endsWith('/on')) return;
    const cmdInfo = commandMap[topic];
    if (!cmdInfo) return;

    const rawVal = payloadBuf.toString();
    const shVal = formatValueForSprut(rawVal, cmdInfo);
    client.publish(cmdInfo.shSetTopic, String(shVal), { retain: false });
});

function syncDiscoveryList(acc) {
    if (!config.auto_discover) return;
    const existing = config.devices.find(d => String(d.id) === String(acc.id));
    if (!existing) {
        config.devices.push({
            id: String(acc.id),
            sprut_name: acc.name,
            custom_name: '',
            enabled: false
        });
        scheduleSaveConfig();
    } else if (existing.sprut_name !== acc.name) {
        existing.sprut_name = acc.name;
        scheduleSaveConfig();
    }
}

function isAccessoryEnabled(accId) {
    const devCfg = config.devices.find(d => String(d.id) === String(accId));
    return Boolean(devCfg && devCfg.enabled);
}

const rebuildTimers = {};
function scheduleRebuild(accId) {
    if (rebuildTimers[accId]) clearTimeout(rebuildTimers[accId]);
    rebuildTimers[accId] = setTimeout(() => {
        delete rebuildTimers[accId];
        rebuildVirtualDevice(accId);
    }, 500);
}

function mapCharacteristicToWb(charObj, srv, acc) {
    const m = charObj.meta;
    if (!m.type || IGNORED_CHAR_TYPES.has(m.type)) return null;
    if (m.hidden === 'true') return null;
    if (m.read === 'false' && m.write !== 'true') return null;

    const writable = (m.write === 'true');
    const format = (m.format || '').toLowerCase();
    const minVal = m.minValue !== undefined ? Number(m.minValue) : undefined;
    const maxVal = m.maxValue !== undefined ? Number(m.maxValue) : undefined;
    const unit = m.unit || '';

    let wbType = 'value';
    if (format === 'bool' || m.type === 'On' || m.type === 'MotionDetected' || m.type === 'ContactSensorState' || m.type === 'OccupancyDetected' || m.type === 'LeakDetected' || m.type === 'SmokeDetected') {
        wbType = 'switch';
    } else if (writable && (format === 'int' || format === 'uint8' || format === 'uint16' || format === 'uint32' || format === 'float') && minVal !== undefined && maxVal !== undefined) {
        wbType = 'range';
    } else if (format === 'string') {
        wbType = 'text';
    } else {
        wbType = 'value';
    }

    const baseLabel = (srv.name && srv.name !== acc.name && srv.name !== srv.type)
        ? srv.name
        : translateCharType(m.type);

    const ruTitle = (srv.name && srv.name !== acc.name && srv.name !== srv.type && m.type !== 'On')
        ? `${srv.name} (${translateCharType(m.type)})`
        : baseLabel;

    return {
        wbType,
        readonly: !writable,
        min: wbType === 'range' ? minVal : undefined,
        max: wbType === 'range' ? maxVal : undefined,
        units: unit || undefined,
        ruTitle,
        format,
        charType: m.type
    };
}

function translateCharType(type) {
    const dict = {
        'On': 'Состояние',
        'Brightness': 'Яркость',
        'ColorTemperature': 'Цветовая температура',
        'Hue': 'Оттенок',
        'Saturation': 'Насыщенность',
        'CurrentTemperature': 'Температура',
        'TargetTemperature': 'Целевая температура',
        'CurrentRelativeHumidity': 'Влажность',
        'CurrentAmbientLightLevel': 'Освещённость',
        'MotionDetected': 'Движение',
        'OccupancyDetected': 'Присутствие',
        'ContactSensorState': 'Открытие',
        'LeakDetected': 'Протечка',
        'SmokeDetected': 'Дым',
        'CarbonDioxideLevel': 'CO2',
        'PM2_5Density': 'PM2.5',
        'PM10Density': 'PM10',
        'AirQuality': 'Качество воздуха',
        'BatteryLevel': 'Батарея',
        'StatusLowBattery': 'Низкий заряд',
        'CurrentPosition': 'Текущая позиция',
        'TargetPosition': 'Целевая позиция',
        'Active': 'Активен',
        'TargetHeatingCoolingState': 'Режим работы',
        'CurrentHeatingCoolingState': 'Текущий режим'
    };
    return dict[type] || type;
}

function formatValueForWb(rawPayload, ctrlInfo) {
    if (ctrlInfo.wbType === 'switch') {
        const v = String(rawPayload).toLowerCase().trim();
        return (v === 'true' || v === '1' || v === 'on') ? '1' : '0';
    }
    return rawPayload;
}

function formatValueForSprut(wbPayload, cmdInfo) {
    if (cmdInfo.wbType === 'switch') {
        const isOn = (wbPayload === '1' || wbPayload === 'true');
        if (cmdInfo.format === 'bool') {
            return isOn ? 'true' : 'false';
        }
        return isOn ? '1' : '0';
    }
    return wbPayload;
}

function rebuildVirtualDevice(accId) {
    const acc = accessories[accId];
    const devCfg = config.devices.find(d => String(d.id) === String(accId));
    if (!acc || !devCfg || !devCfg.enabled) return;

    const displayName = (devCfg.custom_name && devCfg.custom_name.trim()) ? devCfg.custom_name.trim() : acc.name;
    const wbDeviceId = `sh_${slugify(displayName)}_${accId}`;

    if (publishedDevices[accId] && publishedDevices[accId].wbDeviceId !== wbDeviceId) {
        removeVirtualDevice(accId);
    }

    const controls = [];
    const charToControl = {};
    const usedControlIds = new Set();

    Object.keys(acc.services).forEach(srvId => {
        const srv = acc.services[srvId];
        if (!srv.type || IGNORED_SERVICES.has(srv.type)) return;

        Object.keys(srv.chars).forEach(charId => {
            const charObj = srv.chars[charId];
            const mapped = mapCharacteristicToWb(charObj, srv, acc);
            if (!mapped) return;

            let baseCtrlId = `${slugify(mapped.ruTitle)}_${charId}`;
            if (usedControlIds.has(baseCtrlId)) {
                baseCtrlId = `${slugify(mapped.ruTitle)}_${srvId}_${charId}`;
            }
            usedControlIds.add(baseCtrlId);

            const shBaseTopic = `${config.base_topic}/accessories/${accId}/${srvId}/${charId}`;
            const ctrlEntry = {
                wbControlId: baseCtrlId,
                shTopic: shBaseTopic,
                shSetTopic: `${shBaseTopic}/set`,
                ...mapped,
                currentValue: charObj.value
            };

            controls.push(ctrlEntry);
            charToControl[`${srvId}_${charId}`] = ctrlEntry;
        });
    });

    if (controls.length === 0) return;

    client.publish(`/devices/${wbDeviceId}/meta`, JSON.stringify({
        driver: 'spruthub2wb',
        title: { ru: displayName, en: displayName }
    }), { retain: true });
    client.publish(`/devices/${wbDeviceId}/meta/name`, displayName, { retain: true });
    client.publish(`/devices/${wbDeviceId}/meta/driver`, 'spruthub2wb', { retain: true });

    controls.forEach((ctrl, idx) => {
        const ctrlTopic = `/devices/${wbDeviceId}/controls/${ctrl.wbControlId}`;
        const meta = {
            type: ctrl.wbType,
            title: { ru: ctrl.ruTitle, en: ctrl.ruTitle },
            readonly: ctrl.readonly,
            order: idx + 1
        };
        if (ctrl.units) meta.units = ctrl.units;
        if (ctrl.min !== undefined) meta.min = ctrl.min;
        if (ctrl.max !== undefined) meta.max = ctrl.max;

        client.publish(`${ctrlTopic}/meta`, JSON.stringify(meta), { retain: true });
        client.publish(`${ctrlTopic}/meta/type`, ctrl.wbType, { retain: true });
        client.publish(`${ctrlTopic}/meta/readonly`, ctrl.readonly ? '1' : '0', { retain: true });
        client.publish(`${ctrlTopic}/meta/order`, String(idx + 1), { retain: true });
        if (ctrl.max !== undefined) {
            client.publish(`${ctrlTopic}/meta/max`, String(ctrl.max), { retain: true });
        }

        if (ctrl.currentValue !== undefined) {
            const wbVal = formatValueForWb(ctrl.currentValue, ctrl);
            client.publish(ctrlTopic, String(wbVal), { retain: true });
        }

        if (!ctrl.readonly) {
            const onTopic = `${ctrlTopic}/on`;
            commandMap[onTopic] = ctrl;
            client.subscribe(onTopic);
        }
    });

    publishedDevices[accId] = { wbDeviceId, charToControl };
    console.log(`[WB] Опубликовано устройство: "${displayName}" -> /devices/${wbDeviceId} (контролов: ${controls.length})`);
}

function removeVirtualDevice(accId) {
    const pub = publishedDevices[accId];
    if (!pub) return;

    const prefix = `/devices/${pub.wbDeviceId}`;
    Object.values(pub.charToControl).forEach(ctrl => {
        const ctrlTopic = `${prefix}/controls/${ctrl.wbControlId}`;
        delete commandMap[`${ctrlTopic}/on`];
        client.unsubscribe(`${ctrlTopic}/on`);
        client.publish(ctrlTopic, '', { retain: true });
        client.publish(`${ctrlTopic}/meta`, '', { retain: true });
        client.publish(`${ctrlTopic}/meta/type`, '', { retain: true });
        client.publish(`${ctrlTopic}/meta/readonly`, '', { retain: true });
    });

    client.publish(`${prefix}/meta`, '', { retain: true });
    client.publish(`${prefix}/meta/name`, '', { retain: true });
    client.publish(`${prefix}/meta/driver`, '', { retain: true });

    delete publishedDevices[accId];
    console.log(`[WB] Удалено устройство: ${pub.wbDeviceId}`);
}

function reconcileAllDevices() {
    Object.keys(publishedDevices).forEach(accId => {
        if (!isAccessoryEnabled(accId)) {
            removeVirtualDevice(accId);
        }
    });

    config.devices.forEach(devCfg => {
        if (devCfg.enabled && accessories[devCfg.id]) {
            rebuildVirtualDevice(devCfg.id);
        }
    });
}

fs.watchFile(CONFIG_PATH, { interval: 1000 }, () => {
    if (ignoreNextWatch) return;
    console.log('[CONFIG] Обнаружено изменение файла конфигурации из UI, применяем...');
    const oldBase = config.base_topic;
    loadConfig();
    if (oldBase !== config.base_topic) {
        subscribeToSprut();
    }
    reconcileAllDevices();
});
