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


