require('dotenv').config();
const mqtt = require('mqtt');

const port = Number(process.env.MQTT_PORT || 8883);
const protocol = port === 8883 ? 'mqtts' : 'mqtt';
const host = process.env.MQTT_HOST;
if (!host) {
  console.error('MQTT_HOST is not configured');
  process.exit(1);
}

const client = mqtt.connect(`${protocol}://${host}`, {
  port,
  clientId: `${process.env.MQTT_CLIENT_ID || 'jamur-backend'}-simulator-${process.pid}`,
  username: process.env.MQTT_USERNAME || undefined,
  password: process.env.MQTT_PASSWORD || undefined,
  clean: true,
  reconnectPeriod: 3000,
  connectTimeout: 30000,
  rejectUnauthorized: process.env.NODE_ENV === 'production'
});

const messages = [
  ['jamur/node2/soil', '55'],
  ['jamur/node2/air_temp', '30.2'],
  ['jamur/node2/rh', '69'],
  ['jamur/node2/battery', '4.03'],
  ['jamur/node2/battery_percent', '81'],
  ['jamur/node2/charging', '0']
];

client.on('connect', () => {
  let remaining = messages.length;
  for (const [topic, payload] of messages) {
    client.publish(topic, payload, { qos: 0 }, (error) => {
      if (error) {
        console.error(`Publish failed: ${topic}`);
      } else {
        console.log(`Published ${topic}=${payload}`);
      }
      remaining -= 1;
      if (remaining === 0) client.end(true);
    });
  }
});
client.on('error', (error) => {
  console.error(`MQTT error: ${error.message}`);
  client.end(true);
});
