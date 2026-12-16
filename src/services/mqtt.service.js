const { prisma } = require('../config/database');
const { writeSensor } = require('./influx.service');
const { notifySensorThreshold } = require('./notification.service');
const logger = require('../utils/logger');
const env = require('../config/env');
const { MAX_NODE_ID } = require('../config/nodes');

const latest = new Map();
const pendingSaves = new Map();
const DEBUG_MESSAGE_LIMIT = 50;
const subscribedTopics = [
  'jamur/+/soil',
  'jamur/+/suhu',
  'jamur/+/air_temp',
  'jamur/+/rh',
  'jamur/+/battery',
  'jamur/+/battery_percent',
  'jamur/+/charging',
  'jamur/+/status',
  // 'jamur/notifikasi',
  // 'jamur/debug/test'
];
const messages = [];
let io;
let client;
let lastMessageLogAt = 0;

function setSocketServer(socketServer) {
  io = socketServer;
}

function publish(topic, payload) {
  if (!client || !client.connected) {
    throw Object.assign(new Error('MQTT broker is not connected'), { status: 503 });
  }
  return new Promise((resolve, reject) => {
    client.publish(topic, String(payload), { qos: 1 }, (error) => {
      if (error) {
        logger.error('MQTT publish failed', { topic, message: error.message });
        reject(error);
      } else {
        logger.info('MQTT message published', { topic, payload: String(payload) });
        resolve();
      }
    });
  });
}

function getNodeState(nodeId) {
  return latest.get(String(nodeId)) || {
    nodeId: Number(nodeId),
    temperature: null,
    airTemperature: null,
    humidity: null,
    soilMoisture: null,
    batteryVoltage: null,
    batteryPercent: null,
    isCharging: null,
    timestamp: null,
    lastSeen: null,
    isOnline: false
  };
}

function isOnline(lastSeen) {
  if (!lastSeen) return false;
  const ageMs = Date.now() - new Date(lastSeen).getTime();
  return Number.isFinite(ageMs) && ageMs >= 0 && ageMs < env.NODE_OFFLINE_SECONDS * 1000;
}

function validPayload(field, value) {
  const ranges = {
    soil: [0, 100],
    suhu: [-55, 125],
    air_temp: [-40, 100],
    rh: [0, 100],
    battery: [0, 20],
    battery_percent: [0, 100]
  };
  if (!Number.isFinite(value)) return false;
  if (field === 'charging') return value === 0 || value === 1;
  const range = ranges[field];
  return Boolean(range && value >= range[0] && value <= range[1]);
}

async function persistSnapshot(node, snapshot) {
  try {
    await prisma.sensorData.create({
      data: {
        nodeId: node.nodeId,
        soil_moisture: snapshot.soilMoisture,
        temperature: snapshot.temperature,
        air_temperature: snapshot.airTemperature,
        humidity: snapshot.humidity,
        battery_voltage: snapshot.batteryVoltage,
        battery_percent: snapshot.batteryPercent,
        is_charging: snapshot.isCharging ?? false,
        createdAt: new Date(snapshot.timestamp)
      }
    });
  } catch (error) {
    logger.error('Could not persist sensor reading to PostgreSQL', {
      nodeId: node.nodeId,
      message: error.message
    });
  }
  try {
    await writeSensor({ ...snapshot, userId: node.userId });
  } catch (error) {
    logger.error('Could not persist sensor reading to InfluxDB', {
      nodeId: node.nodeId,
      message: error.message
    });
  }
}

async function processSensor(nodeId, field, value) {
  const fieldName = {
    suhu: 'temperature',
    air_temp: 'airTemperature',
    rh: 'humidity',
    soil: 'soilMoisture',
    battery: 'batteryVoltage',
    battery_percent: 'batteryPercent',
    charging: 'isCharging'
  }[field];
  if (!fieldName) return;
  if (!validPayload(field, value)) {
    logger.warn('Ignoring invalid MQTT sensor payload', {
      nodeId: Number(nodeId),
      field,
      value
    });
    return;
  }

  const now = new Date();
  const reading = getNodeState(nodeId);
  reading[fieldName] = field === 'charging' ? value === 1 : value;
  reading.timestamp = now.toISOString();
  reading.lastSeen = now.toISOString();
  reading.isOnline = true;
  latest.set(String(nodeId), reading);

  if (io) io.to(`node:${reading.nodeId}`).emit('sensor:update', reading);

  const node = await prisma.node.findUnique({ where: { nodeId: Number(nodeId) } });
  if (!node) {
    logger.warn('Ignoring sensor reading for unknown MQTT node', { nodeId: Number(nodeId) });
    return;
  }
  if (!node.isActive) return;

  const key = String(nodeId);
  if (pendingSaves.has(key)) clearTimeout(pendingSaves.get(key));
  pendingSaves.set(key, setTimeout(async () => {
    pendingSaves.delete(key);
    const snapshot = getNodeState(nodeId);
    await persistSnapshot(node, snapshot);
    await notifySensorThreshold(node, snapshot);
  }, 250));
}

async function processStatus(nodeId, message) {
  let raw = message.toString().trim().toLowerCase();
  try {
    const parsed = JSON.parse(raw);
    raw = String(parsed.status || parsed.online || raw).toLowerCase();
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  const isOnlineStatus = raw === 'online' || raw === '1' || raw === 'true';
  const state = getNodeState(nodeId);
  state.lastSeen = isOnlineStatus ? new Date().toISOString() : state.lastSeen;
  state.isOnline = isOnlineStatus ? true : isOnline(state.lastSeen);
  latest.set(String(nodeId), state);
  if (io) {
    io.to(`node:${nodeId}`).emit('node:status', {
      nodeId: Number(nodeId),
      isOnline: state.isOnline,
      lastSeen: state.lastSeen,
      lastUpdate: state.lastSeen
    });
  }
}

function subscribe(clientInstance) {
  clientInstance.subscribe(subscribedTopics, { qos: 1 }, (error, granted) => {
    if (error) {
      const rejectedTopics = error.packet?.granted
        ?.flatMap((reasonCode, index) => reasonCode >= 0x80
          ? [{ topic: granted?.[index]?.topic, reasonCode }]
          : []) || [];
      logger.error('MQTT subscription failed', {
        message: error.message,
        ...(rejectedTopics.length > 0 ? { rejectedTopics } : {})
      });
    } else {
      logger.info('Subscribed to MQTT topics', { granted });
    }
  });
}

function startMqtt(clientInstance, socketServer) {
  client = clientInstance;
  io = socketServer;
  if (!client) return;

  client.on('connect', () => {
    logger.info('MQTT connected to broker');
    subscribe(client);
  });
  client.on('reconnect', () => logger.warn('Reconnecting to MQTT broker'));
  client.on('close', () => logger.warn('MQTT connection closed'));
  client.on('offline', () => logger.warn('MQTT client is offline'));
  client.on('error', (error) => logger.error('MQTT connection error', { message: error.message }));

  client.on('message', (topic, message) => {
    const payload = message.toString();
    const receivedAt = new Date().toISOString();
    const now = Date.now();
    if (topic === 'jamur/debug/test' || now - lastMessageLogAt >= 1000) {
      logger.info('MQTT message received', { topic, payload });
      lastMessageLogAt = now;
    } else {
      logger.debug('MQTT message received', { topic, payload });
    }
    messages.push({ topic, payload, timestamp: receivedAt });
    if (messages.length > DEBUG_MESSAGE_LIMIT) messages.shift();

    try {
      if (topic === 'jamur/debug/test') return;
      const statusMatch = topic.match(/^jamur\/node(\d+)\/status$/);
      const sensorMatch = topic.match(/^jamur\/node(\d+)\/(soil|suhu|air_temp|rh|battery|battery_percent|charging)$/);
      if (topic === 'jamur/notifikasi') {
        handleBroadcastNotification(message).catch((error) =>
          logger.error('MQTT notification handling failed', { message: error.message }));
      } else if (statusMatch) {
        const nodeId = Number(statusMatch[1]);
        if (nodeId >= 1 && nodeId <= MAX_NODE_ID) {
          processStatus(statusMatch[1], message).catch((error) =>
            logger.error('MQTT status handling failed', { message: error.message }));
        }
      } else if (sensorMatch) {
        const nodeId = Number(sensorMatch[1]);
        if (nodeId >= 1 && nodeId <= MAX_NODE_ID) {
          const value = Number(payload.trim());
          processSensor(sensorMatch[1], sensorMatch[2], value).catch((error) =>
            logger.error('MQTT sensor handling failed', { topic, message: error.message }));
        }
      }
    } catch (error) {
      logger.error('MQTT message handler failed', { topic, message: error.message });
    }
  });
}

function getStatus() {
  return {
    connected: Boolean(client && client.connected),
    messages: messages.slice(-10)
  };
}

function getMessages() {
  return messages.slice(-10);
}

async function handleBroadcastNotification(payload) {
  const parsed = JSON.parse(payload.toString());
  if (!parsed || typeof parsed.title !== 'string' || typeof parsed.message !== 'string') {
    throw new Error('Invalid notification payload');
  }
  const users = await prisma.user.findMany({ select: { id: true } });
  const { createNotification } = require('./notification.service');
  for (const user of users) {
    await createNotification({
      userId: user.id,
      title: parsed.title,
      message: parsed.message,
      type: parsed.type || 'info'
    });
  }
}

function getLatest(nodeIds) {
  return nodeIds.map((nodeId) => {
    const state = getNodeState(nodeId);
    return {
      ...state,
      isOnline: isOnline(state.lastSeen)
    };
  });
}

module.exports = { startMqtt, setSocketServer, publish, getLatest, getStatus, getMessages, isOnline };
