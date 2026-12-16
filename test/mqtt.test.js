process.env.DATABASE_URL = 'postgresql://test:test@localhost:5432/jamur_monitor';
process.env.JWT_SECRET = 'unit-test-secret-value-at-least-32-characters';
process.env.NODE_ENV = 'test';

const { EventEmitter } = require('events');
jest.mock('../src/services/influx.service', () => ({
  writeSensor: jest.fn().mockResolvedValue()
}));
jest.mock('../src/services/notification.service', () => ({
  notifySensorThreshold: jest.fn().mockResolvedValue()
}));
const mqttService = require('../src/services/mqtt.service');

describe('MQTT subscriptions', () => {
  test('uses compact topic filters to subscribe to node telemetry after connect', () => {
    const client = new EventEmitter();
    client.subscribe = jest.fn((topics, options, callback) => callback(null));

    mqttService.startMqtt(client, null);
    expect(client.subscribe).not.toHaveBeenCalled();

    client.emit('connect');

    expect(client.subscribe).toHaveBeenCalledWith(
      [
        'jamur/+/soil', 'jamur/+/suhu',
        'jamur/+/air_temp', 'jamur/+/rh',
        'jamur/+/battery', 'jamur/+/battery_percent', 'jamur/+/charging', 'jamur/+/status',
        'jamur/notifikasi', 'jamur/debug/test'
      ],
      { qos: 1 },
      expect.any(Function)
    );
  });

  test('logs topics rejected by the broker', () => {
    const client = new EventEmitter();
    const logger = require('../src/utils/logger');
    const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => {});
    client.subscribe = jest.fn((topics, options, callback) => callback(
      Object.assign(new Error('Subscribe error: Unspecified error'), {
        packet: { granted: topics.map((_, index) => index === 4 ? 0x80 : 1) }
      }),
      topics.map((topic) => ({ topic }))
    ));

    mqttService.startMqtt(client, null);
    client.emit('connect');

    expect(errorSpy).toHaveBeenCalledWith('MQTT subscription failed', {
      message: 'Subscribe error: Unspecified error',
      rejectedTopics: [{ topic: 'jamur/+/battery', reasonCode: 0x80 }]
    });
    errorSpy.mockRestore();
  });

  test('updates latest battery telemetry from per-node MQTT topics', async () => {
    const { prisma } = require('../src/config/database');
    const nodeQuery = jest.spyOn(prisma.node, 'findUnique').mockResolvedValue(null);
    const client = new EventEmitter();
    client.subscribe = jest.fn();
    mqttService.startMqtt(client, null);

    client.emit('message', 'jamur/node1/battery', Buffer.from('3.87'));
    client.emit('message', 'jamur/node1/battery_percent', Buffer.from('72'));
    await new Promise((resolve) => setImmediate(resolve));

    expect(mqttService.getLatest([1])[0]).toMatchObject({
      batteryVoltage: 3.87,
      batteryPercent: 72
    });
    nodeQuery.mockRestore();
  });

  test('persists charging telemetry from the charging MQTT topic', async () => {
    const { prisma } = require('../src/config/database');
    const nodeQuery = jest.spyOn(prisma.node, 'findUnique').mockResolvedValue({
      id: 1,
      nodeId: 1,
      userId: 1,
      mode: 'manual',
      isActive: true,
      targetTemp: 25,
      targetSoil: 70
    });
    const sensorCreate = jest.spyOn(prisma.sensorData, 'create').mockResolvedValue({});
    const client = new EventEmitter();
    client.connected = true;
    client.subscribe = jest.fn();
    client.publish = jest.fn();
    mqttService.startMqtt(client, null);

    client.emit('message', 'jamur/node1/charging', Buffer.from('1'));
    await new Promise((resolve) => setTimeout(resolve, 300));

    expect(mqttService.getLatest([1])[0]).toMatchObject({ isCharging: true });
    expect(sensorCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ is_charging: true })
    });
    expect(client.publish).not.toHaveBeenCalled();
    sensorCreate.mockRestore();
    nodeQuery.mockRestore();
  });

  test('persists each individual sensor topic as the latest known PostgreSQL snapshot', async () => {
    const { prisma } = require('../src/config/database');
    const nodeQuery = jest.spyOn(prisma.node, 'findUnique').mockResolvedValue({
      id: 1,
      nodeId: 1,
      userId: 2,
      mode: 'manual',
      isActive: true,
      targetTemp: 25,
      targetSoil: 0
    });
    const sensorCreate = jest.spyOn(prisma.sensorData, 'create').mockResolvedValue({});
    const client = new EventEmitter();
    client.subscribe = jest.fn();
    mqttService.startMqtt(client, null);

    for (const [field, value] of [
      ['soil', '9'],
      ['suhu', '25.5'],
      ['battery', '3.87'],
      ['battery_percent', '72']
    ]) {
      client.emit(`message`, `jamur/node1/${field}`, Buffer.from(value));
      await new Promise((resolve) => setImmediate(resolve));
    }
    await new Promise((resolve) => setTimeout(resolve, 300));

    expect(sensorCreate).toHaveBeenCalledTimes(1);
    expect(sensorCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        nodeId: 1,
        soil_moisture: 9,
        temperature: 25.5,
        battery_voltage: 3.87,
        battery_percent: 72,
        createdAt: expect.any(Date)
      })
    });
    expect(sensorCreate.mock.calls[0][0].data.humidity).toBeNull();
    sensorCreate.mockRestore();
    nodeQuery.mockRestore();
  });

  test('handles humidity and air-temperature telemetry', async () => {
    const { prisma } = require('../src/config/database');
    const nodeQuery = jest.spyOn(prisma.node, 'findUnique').mockResolvedValue({
      id: 2,
      nodeId: 2,
      userId: 2,
      mode: 'auto',
      isActive: true,
      targetTemp: 25,
      targetSoil: 70
    });
    jest.spyOn(prisma.sensorData, 'create').mockResolvedValue({});
    const client = new EventEmitter();
    client.subscribe = jest.fn();
    mqttService.startMqtt(client, null);

    client.emit('message', 'jamur/node2/rh', Buffer.from('80'));
    client.emit('message', 'jamur/node2/air_temp', Buffer.from('30.2'));
    await new Promise((resolve) => setTimeout(resolve, 300));

    expect(nodeQuery).toHaveBeenCalled();
    expect(mqttService.getLatest([2])[0]).toMatchObject({
      humidity: 80,
      airTemperature: 30.2,
      temperature: null
    });
    prisma.sensorData.create.mockRestore();
    nodeQuery.mockRestore();
  });

  test.each(['auto', 'manual'])('sensor readings never publish pump commands in %s mode', async (mode) => {
    const { prisma } = require('../src/config/database');
    const nodeQuery = jest.spyOn(prisma.node, 'findUnique').mockResolvedValue({
      id: 1,
      nodeId: 1,
      userId: 1,
      mode,
      isActive: true,
      targetTemp: 25,
      targetSoil: 70
    });
    const sensorCreate = jest.spyOn(prisma.sensorData, 'create').mockResolvedValue({});
    const client = new EventEmitter();
    client.connected = true;
    client.subscribe = jest.fn();
    client.publish = jest.fn((topic, payload, options, callback) => callback(null));
    mqttService.startMqtt(client, null);

    for (const [field, value] of [['soil', '40'], ['soil', '45'], ['suhu', '30']]) {
      client.emit('message', `jamur/node1/${field}`, Buffer.from(value));
      await new Promise((resolve) => setImmediate(resolve));
    }
    await new Promise((resolve) => setTimeout(resolve, 300));

    expect(client.publish).not.toHaveBeenCalled();
    expect(sensorCreate).toHaveBeenCalled();
    sensorCreate.mockRestore();
    nodeQuery.mockRestore();
  });

  test.each(['auto', 'manual'])('sensor readings never publish pump commands in %s mode', async (mode) => {
    const { prisma } = require('../src/config/database');
    const nodeQuery = jest.spyOn(prisma.node, 'findUnique').mockResolvedValue({
      id: 1,
      nodeId: 1,
      userId: 1,
      mode,
      isActive: true,
      targetTemp: 25,
      targetSoil: 70
    });
    const sensorCreate = jest.spyOn(prisma.sensorData, 'create').mockResolvedValue({});
    const client = new EventEmitter();
    client.connected = true;
    client.subscribe = jest.fn();
    client.publish = jest.fn((topic, payload, options, callback) => callback(null));
    mqttService.startMqtt(client, null);

    for (const [field, value] of [['soil', '40'], ['soil', '45'], ['suhu', '30']]) {
      client.emit('message', `jamur/node1/${field}`, Buffer.from(value));
      await new Promise((resolve) => setImmediate(resolve));
    }
    await new Promise((resolve) => setTimeout(resolve, 300));

    expect(client.publish).not.toHaveBeenCalled();
    sensorCreate.mockRestore();
    nodeQuery.mockRestore();
  });

  test('handles soil messages for nodes missing from the database without publishing', async () => {
    const { prisma } = require('../src/config/database');
    const nodeQuery = jest.spyOn(prisma.node, 'findUnique').mockResolvedValue(null);
    const logger = require('../src/utils/logger');
    const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => {});
    const client = new EventEmitter();
    client.subscribe = jest.fn();
    client.publish = jest.fn();
    mqttService.startMqtt(client, null);

    client.emit('message', 'jamur/node2/soil', Buffer.from('30'));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(client.publish).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith('Ignoring sensor reading for unknown MQTT node', { nodeId: 2 });
    warnSpy.mockRestore();
    nodeQuery.mockRestore();
  });

  test('records and logs received MQTT messages for the debug endpoints', () => {
    const client = new EventEmitter();
    client.subscribe = jest.fn();
    const logger = require('../src/utils/logger');
    const logSpy = jest.spyOn(logger, 'info').mockImplementation(() => {});
    const existingMessages = mqttService.getMessages();

    mqttService.startMqtt(client, null);
    client.emit('message', 'jamur/debug/test', Buffer.from('diagnostic'));

    expect(mqttService.getStatus().connected).toBe(false);
    expect(mqttService.getMessages()).toHaveLength(Math.min(existingMessages.length + 1, 10));
    expect(mqttService.getMessages().at(-1)).toMatchObject({
      topic: 'jamur/debug/test',
      payload: 'diagnostic'
    });
    expect(logSpy).toHaveBeenCalledWith('MQTT message received', {
      topic: 'jamur/debug/test',
      payload: 'diagnostic'
    });

    logSpy.mockRestore();
  });

  test('ignores sensor messages from nodes above two', async () => {
    const client = new EventEmitter();
    client.subscribe = jest.fn();
    mqttService.startMqtt(client, null);

    client.emit('message', 'jamur/node3/soil', Buffer.from('42'));
    await new Promise((resolve) => setImmediate(resolve));

    expect(mqttService.getLatest([3])[0]).toMatchObject({
      soilMoisture: null,
      timestamp: null
    });
  });

  test('publishes through the connected broker and rejects when disconnected', async () => {
    const client = new EventEmitter();
    client.connected = true;
    client.subscribe = jest.fn();
    client.publish = jest.fn((topic, payload, options, callback) => callback(null));
    mqttService.startMqtt(client, null);

    await expect(mqttService.publish('jamur/debug/test', 'ok')).resolves.toBeUndefined();
    expect(client.publish).toHaveBeenCalledWith(
      'jamur/debug/test',
      'ok',
      { qos: 1 },
      expect.any(Function)
    );

    client.connected = false;
    expect(() => mqttService.publish('jamur/debug/test', 'ok')).toThrow(expect.objectContaining({
      message: 'MQTT broker is not connected',
      status: 503
    }));
  });
});
