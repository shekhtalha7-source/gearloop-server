import express from 'express'; // web server framework
import cors from 'cors'; // lets the Next.js client call this server
import 'dotenv/config'; // loads values from the .env file
import crypto from 'node:crypto'; // used for safe string compare (admin code)
import jwt from 'jsonwebtoken'; // checks the login token
import Stripe from 'stripe'; // Stripe payment library
import { MongoClient, ObjectId } from 'mongodb'; // MongoDB driver


// =====================================
// 1. APP CONFIGURATION
// =====================================

const app = express(); // create the server app
const port = process.env.PORT || 5000; // server port (default 5000)
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY); // Stripe client with secret key
const CLIENT_URL = (process.env.CLIENT_URL || 'http://localhost:3000').replace(/\/$/, ''); // client address, no trailing slash


// =====================================================
// 2. CONSTANTS
// =====================================================

// Allowed equipment categories
const CATEGORIES = [
    'Construction Equipment',
    'Photography Equipment',
    'Vehicles & Transportation',
    'Agriculture Equipment',
    'Electronics',
    'Event Equipment',
];

const RENTAL_TYPES = ['Daily', 'Weekly', 'Monthly']; // allowed rental types
const ROLES = ['customer', 'owner', 'admin']; // allowed user roles
const EQUIPMENT_STATUSES = ['pending', 'approved', 'rejected']; // equipment approval states

// How many days make one "unit" for each rental type (used for price)
const DAYS_PER_UNIT = { Daily: 1, Weekly: 7, Monthly: 30 };

// Each customer gets 3 free rentals every month
const FREE_RENTALS_PER_MONTH = 3;

const DAY_MS = 24 * 60 * 60 * 1000; // milliseconds in one day


// =====================================================
// 3. MONGODB CONNECTION
// What it does: connects to Atlas, makes collections and indexes
// Why: keep credentials in .env, not in code
// =====================================================

const client = new MongoClient(`mongodb://${process.env.DB_USER}:${process.env.DB_PASSWORD}@ac-sokyfvi-shard-00-00.fnqgawu.mongodb.net:27017,ac-sokyfvi-shard-00-01.fnqgawu.mongodb.net:27017,ac-sokyfvi-shard-00-02.fnqgawu.mongodb.net:27017/?ssl=true&replicaSet=atlas-7ghrx6-shard-0&authSource=admin`);
await client.connect(); // connect before the server starts
console.log('You successfully connected to MongoDB!');

const database = client.db(process.env.DB_NAME || 'gearloopdb'); // choose the database

// 'user' collection is created by Better Auth; the role field lives here
const users = database.collection('user');
const equipment = database.collection('equipment'); // all equipment
const bookings = database.collection('bookings'); // all bookings
const favorites = database.collection('favorites'); // saved equipment per user
const payments = database.collection('payments'); // Stripe payment records
const reviews = database.collection('reviews'); // customer reviews

// Indexes: make search fast and stop duplicates
await equipment.createIndex({ status: 1, category: 1 }); // fast filter by status and category
await equipment.createIndex({ ownerEmail: 1 }); // fast "my equipment" lookup
await favorites.createIndex({ userEmail: 1, equipmentId: 1 }, { unique: true }); // no duplicate favorite
await bookings.createIndex({ equipmentId: 1, startDate: 1, endDate: 1 }); // fast availability check
await bookings.createIndex({ customerEmail: 1 }); // fast "my rentals" lookup
await bookings.createIndex({ ownerEmail: 1 }); // fast owner bookings lookup

// Stops two bookings from the same Stripe session
// (free bookings have no session id, so we use a partial index)
await bookings.createIndex(
    { stripeSessionId: 1 },
    { unique: true, partialFilterExpression: { stripeSessionId: { $type: 'string' } } }
);
await payments.createIndex(
    { sessionId: 1 },
    { unique: true, partialFilterExpression: { sessionId: { $type: 'string' } } }
);


