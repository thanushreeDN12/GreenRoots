import jwt from 'jsonwebtoken';
import dotenv from 'dotenv';

dotenv.config();

const getJwtSecret = () => process.env.JWT_SECRET || 'greenroots_default_jwt_secret_dev_key_2026';

const authentication = (req, res, next) => {
    try {
        const authHeader = req.headers.authorization;
        if (!authHeader || !authHeader.startsWith('Bearer ')) {
            return res.status(401).json({ message: 'Authentication token required' });
        }

        const token = authHeader.split(' ')[1];
        if (!token) {
            return res.status(401).json({ message: 'Authentication token missing' });
        }

        const decodedData = jwt.verify(token, getJwtSecret());
        req.userid = decodedData?.id;
        req.user = decodedData;

        return next();
    } catch (err) {
        const isJwtError = err.name === 'TokenExpiredError' || err.name === 'JsonWebTokenError';
        return res.status(isJwtError ? 401 : 500).json({
            message: isJwtError ? 'Invalid or expired authentication token' : 'Authentication error'
        });
    }
};

export default authentication;
