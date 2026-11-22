
import express from 'express';

import cors from 'cors';
import 'dotenv/config';
import jwt from 'jsonwebtoken';
import Stripe from 'stripe';
import { MongoClient, ObjectId } from 'mongodb';


// =====================================
// 1. APP CONFIGURATION
// =====================================


const app = express();
const port = process.env.PORT || 5000;
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);



// =====================================================
// 2. CONSTANTS
// =====================================================

const CATEGORIES = [
    'Construction Equipment',
    'Photography Equipment',
    'Vehicles & Transportation',
    'Agriculture Equipment',
    'Electronics',
    'Event Equipment',
];

const RENTAL_TYPES = ['Daily', 'Weekly', 'Monthly'];
const ROLES = ['customer', 'owner', 'admin'];
const EQUIPMENT_STATUSES = ['pending', 'approved', 'rejected'];

// Rental Type অনুযায়ী কত দিনে একটি "ইউনিট" ধরা হবে (দাম হিসাবের জন্য)
const DAYS_PER_UNIT = { Daily: 1, Weekly: 7, Monthly: 30 };

// =====================================================
// 3. MONGODB CONNECTION
// কী করে: .env-এর MONGODB_URI দিয়ে কানেক্ট করে, কালেকশন ও ইনডেক্স বানায়
// কেন: ক্রেডেনশিয়াল কোডে না রেখে .env-এ রাখা নিরাপদ (অ্যাসাইনমেন্টের শর্ত)
// =====================================================

const client = new MongoClient(process.env.MONGODB_URI);
await client.connect();
console.log('You successfully connected to MongoDB!');

const database = client.db(process.env.DB_NAME || 'gearloopdb');

// 'user' কালেকশন Better Auth নিজে তৈরি করে, role ফিল্ড এখানেই থাকে
const users = database.collection('user');
const equipment = database.collection('equipment');
const bookings = database.collection('bookings');
const favorites = database.collection('favorites');
const payments = database.collection('payments');
const reviews = database.collection('reviews');

// ইনডেক্স: সার্চ দ্রুত করে, আর ডুপ্লিকেট favorite আটকায়
await equipment.createIndex({ status: 1, category: 1 });
await equipment.createIndex({ ownerEmail: 1 });
await favorites.createIndex({ userEmail: 1, equipmentId: 1 }, { unique: true });
await bookings.createIndex({ equipmentId: 1, startDate: 1, endDate: 1 });
await bookings.createIndex({ customerEmail: 1 });
await bookings.createIndex({ ownerEmail: 1 });
