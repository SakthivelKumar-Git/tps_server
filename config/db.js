import mongoose from 'mongoose';
import CompanySetting from '../models/CompanySetting.js';
import { seedAdminUser } from '../seeders/userSeeder.js';
import { runMigrationsUp } from '../utils/migrator.js';
import { seedWebsiteContent } from '../seeders/websiteContentSeeder.js';

let mongoConnected = false;

export const isMongoConnected = () => mongoConnected && mongoose.connection.readyState === 1;

mongoose.connection.on('connected', () => {
  mongoConnected = true;
});

mongoose.connection.on('reconnected', () => {
  mongoConnected = true;
  console.log('MongoDB Atlas Reconnected');
});

mongoose.connection.on('disconnected', () => {
  mongoConnected = false;
  console.warn('MongoDB Atlas Disconnected');
});

mongoose.connection.on('error', (err) => {
  mongoConnected = false;
  console.error('MongoDB Atlas Connection Error:', err.message);
});

const initializeCoreConfig = async () => {
  await seedAdminUser();

  if ((await CompanySetting.countDocuments()) === 0) {
    await CompanySetting.create({ key: 'default' });
  }
  await seedWebsiteContent();
};

export const connectDB = async () => {
  const uri = process.env.MONGODB_URI;
  const dbName = process.env.MONGODB_DB_NAME || 'true_power_solutions';
  if (!uri || uri.includes('127.0.0.1') || uri.includes('localhost')) {
    const err = new Error('MONGODB_URI is missing or points to localhost. A valid MongoDB Atlas URI is required.');
    mongoConnected = false;
    console.error('MongoDB Atlas Configuration Error:', err.message);
    throw err;
  }

  try {
    const connection = await mongoose.connect(uri, {
      dbName,
      serverSelectionTimeoutMS: 10000,
      maxPoolSize: 20,
      minPoolSize: 5
    });
    mongoConnected = true;

    console.log(`MongoDB Atlas Connected Successfully: ${connection.connection.host}`);
    console.log(`Database: ${connection.connection.name}`);

    await runMigrationsUp(connection.connection.db);
    await initializeCoreConfig();
    return connection;
  } catch (error) {
    mongoConnected = false;
    console.error('MongoDB Atlas Connection Failed:', error.message);
    throw error;
  }
};
