const bedrock = require('bedrock-protocol');
const { Client, GatewayIntentBits, EmbedBuilder, AttachmentBuilder } = require('discord.js');
const fs = require('fs');

// ================================
// CONFIGURATION
// ================================
const CONFIG = {
    // Discord Bot Token - SET THIS!
    DISCORD_TOKEN: process.env.DISCORD_TOKEN || 'YOUR_DISCORD_BOT_TOKEN_HERE',
    
    // Lifeboat connection
    LIFEBOAT_HOST: 'play.lbsg.net',
    LIFEBOAT_PORT: 19132,
    MC_VERSION: '1.21.100',
    
    // Scanning settings
    START_SM: parseInt(process.env.START_SM) || 1,                    // First SM server to check
    MAX_CONSECUTIVE_FAILURES: parseInt(process.env.MAX_CONSECUTIVE_FAILURES) || 4,    // Stop after this many "out of rotation" in a row
    TIME_PER_SERVER: parseInt(process.env.TIME_PER_SERVER) || 8000,          // Time to spend on each server (ms)
    TRANSFER_WAIT: 3000,            // Time to wait after transfer command
    PLAYER_CONFIRM_TIME: 5000,      // Time to confirm player stays on server
    
    // Name matching
    FUZZY_MATCH_THRESHOLD: parseInt(process.env.FUZZY_MATCH_THRESHOLD) || 2,       // Max character differences for "similar" names
    
    // Lobby detection
    LOBBY_COORD_THRESHOLD: 0,       // Coords below this = lobby
    
    // Output
    LOG_DIR: './logs',
    PLAYER_DB_FILE: './player_sightings.json'
};

// ================================
// UTILITY FUNCTIONS
// ================================

// Calculate Levenshtein distance between two strings
function levenshteinDistance(str1, str2) {
    const s1 = str1.toLowerCase();
    const s2 = str2.toLowerCase();
    
    const costs = [];
    for (let i = 0; i <= s1.length; i++) {
        let lastValue = i;
        for (let j = 0; j <= s2.length; j++) {
            if (i === 0) {
                costs[j] = j;
            } else if (j > 0) {
                let newValue = costs[j - 1];
                if (s1.charAt(i - 1) !== s2.charAt(j - 1)) {
                    newValue = Math.min(Math.min(newValue, lastValue), costs[j]) + 1;
                }
                costs[j - 1] = lastValue;
                lastValue = newValue;
            }
        }
        if (i > 0) {
            costs[s2.length] = lastValue;
        }
    }
    return costs[s2.length];
}

// Check if two names are similar (fuzzy match)
function areNamesSimilar(name1, name2, threshold = CONFIG.FUZZY_MATCH_THRESHOLD) {
    const distance = levenshteinDistance(name1, name2);
    return distance <= threshold;
}

// Find all similar names from a list
function findSimilarNames(targetName, namesList, threshold = CONFIG.FUZZY_MATCH_THRESHOLD) {
    const matches = [];
    const targetLower = targetName.toLowerCase();
    
    for (const name of namesList) {
        const nameLower = name.toLowerCase();
        
        // Exact match (case insensitive)
        if (nameLower === targetLower) {
            matches.push({ name, type: 'exact', distance: 0 });
        }
        // Contains substring
        else if (nameLower.includes(targetLower) || targetLower.includes(nameLower)) {
            matches.push({ name, type: 'contains', distance: Math.abs(nameLower.length - targetLower.length) });
        }
        // Fuzzy match
        else {
            const distance = levenshteinDistance(targetName, name);
            if (distance <= threshold) {
                matches.push({ name, type: 'similar', distance });
            }
        }
    }
    
    // Sort by distance (exact matches first, then by similarity)
    matches.sort((a, b) => {
        if (a.type === 'exact' && b.type !== 'exact') return -1;
        if (a.type !== 'exact' && b.type === 'exact') return 1;
        return a.distance - b.distance;
    });
    
    return matches;
}

// ================================
// PLAYER DATABASE
// ================================
class PlayerDatabase {
    constructor() {
        this.sightings = new Map(); // playername -> { server, x, y, z, timestamp }
        this.load();
    }
    
    load() {
        try {
            if (fs.existsSync(CONFIG.PLAYER_DB_FILE)) {
                const data = JSON.parse(fs.readFileSync(CONFIG.PLAYER_DB_FILE, 'utf8'));
                this.sightings = new Map(Object.entries(data));
            }
        } catch (e) {
            console.log('[DB] Could not load player database:', e.message);
        }
    }
    
    save() {
        try {
            const data = Object.fromEntries(this.sightings);
            fs.writeFileSync(CONFIG.PLAYER_DB_FILE, JSON.stringify(data, null, 2));
        } catch (e) {
            console.log('[DB] Could not save player database:', e.message);
        }
    }
    
    update(playerName, server, x, y, z) {
        this.sightings.set(playerName.toLowerCase(), {
            name: playerName,
            server,
            x, y, z,
            timestamp: Date.now()
        });
    }
    
    find(playerName) {
        return this.sightings.get(playerName.toLowerCase());
    }
    
    getAll() {
        return Array.from(this.sightings.values());
    }
    
    getAllNames() {
        return Array.from(this.sightings.keys());
    }
}

// ================================
// ALT DETECTOR - COMPREHENSIVE FINGERPRINTING
// ================================
class AltDetector {
    constructor() {
        this.playerFingerprints = new Map(); // username -> fingerprint data
        this.deviceFingerprints = new Map(); // composite hash -> usernames[]
        this.skinHashes = new Map(); // skin hash -> usernames[]
        this.behavioralProfiles = new Map(); // username -> behavior data
        this.logFile = CONFIG.LOG_DIR + '/alt_detection_log.json';
        this.load();
    }
    
    load() {
        try {
            if (fs.existsSync(this.logFile)) {
                const data = JSON.parse(fs.readFileSync(this.logFile, 'utf8'));
                this.playerFingerprints = new Map(Object.entries(data.playerFingerprints || {}));
                this.deviceFingerprints = new Map(Object.entries(data.deviceFingerprints || {}));
                this.skinHashes = new Map(Object.entries(data.skinHashes || {}));
                this.behavioralProfiles = new Map(Object.entries(data.behavioralProfiles || {}));
                console.log('[ALT DETECTOR] Loaded fingerprint database');
            }
        } catch (e) {
            console.log('[ALT DETECTOR] Could not load database:', e.message);
        }
    }
    
    save() {
        try {
            if (!fs.existsSync(CONFIG.LOG_DIR)) {
                fs.mkdirSync(CONFIG.LOG_DIR, { recursive: true });
            }
            
            const data = {
                playerFingerprints: Object.fromEntries(this.playerFingerprints),
                deviceFingerprints: Object.fromEntries(this.deviceFingerprints),
                skinHashes: Object.fromEntries(this.skinHashes),
                behavioralProfiles: Object.fromEntries(this.behavioralProfiles),
                lastUpdated: new Date().toISOString()
            };
            
            fs.writeFileSync(this.logFile, JSON.stringify(data, null, 2));
            console.log('[ALT DETECTOR] Saved fingerprint database');
        } catch (e) {
            console.log('[ALT DETECTOR] Could not save database:', e.message);
        }
    }
    
    // Record comprehensive player data from add_player packet
    recordPlayer(packet, server) {
        const username = packet.username;
        const timestamp = Date.now();
        
        // Extract all available identifiers
        const identifiers = {
            // Direct packet fields
            uuid: packet.uuid || null,
            deviceId: packet.device_id || null,
            buildPlatform: packet.build_platform || null,
            
            // Skin data
            skinId: packet.skin?.SkinId || packet.skin?.skin_id || null,
            skinResourcePatch: packet.skin?.SkinResourcePatch || null,
            geometryName: packet.skin?.GeometryName || null,
            skinData: packet.skin?.SkinData || packet.skin?.skin_data || null,
            
            // Persona data (marketplace purchases)
            personaPieces: packet.skin?.PersonaPieces || [],
            pieceTintColors: packet.skin?.PieceTintColors || [],
            animationData: packet.skin?.AnimationData || null,
            
            // Runtime data
            runtimeId: packet.runtime_id || null,
            
            // Position (for movement analysis)
            position: packet.position || null,
            
            // Server context
            server: server,
            timestamp: timestamp
        };
        
        // Hash the skin data
        const skinHash = this.hashSkinData(identifiers.skinData);
        const skinGeometryHash = this.hashString(identifiers.geometryName || '');
        const personaHash = this.hashPersonaPieces(identifiers.personaPieces);
        
        // Create device fingerprint (composite of weak signals)
        const deviceFingerprint = this.createDeviceFingerprint({
            deviceId: identifiers.deviceId,
            buildPlatform: identifiers.buildPlatform,
            skinId: identifiers.skinId,
            geometryName: identifiers.geometryName,
            personaPieces: identifiers.personaPieces
        });
        
        // Store player fingerprint
        if (!this.playerFingerprints.has(username)) {
            this.playerFingerprints.set(username, {
                usernames: [username],
                sightings: [],
                identifiers: {},
                skinHistory: [],
                deviceFingerprints: new Set(),
                firstSeen: timestamp,
                lastSeen: timestamp
            });
        }
        
        const profile = this.playerFingerprints.get(username);
        profile.lastSeen = timestamp;
        profile.sightings.push({
            server: server,
            timestamp: timestamp,
            uuid: identifiers.uuid,
            deviceId: identifiers.deviceId,
            buildPlatform: identifiers.buildPlatform,
            runtimeId: identifiers.runtimeId
        });
        
        // Update identifiers (keep most recent)
        profile.identifiers = {
            ...profile.identifiers,
            ...identifiers,
            skinHash,
            skinGeometryHash,
            personaHash,
            deviceFingerprint
        };
        
        // Track skin history
        if (skinHash && !profile.skinHistory.find(s => s.hash === skinHash)) {
            profile.skinHistory.push({
                hash: skinHash,
                skinId: identifiers.skinId,
                geometryHash: skinGeometryHash,
                firstSeen: timestamp
            });
        }
        
        // Track device fingerprints
        if (deviceFingerprint) {
            profile.deviceFingerprints.add(deviceFingerprint);
        }
        
        // Map device fingerprint to usernames
        if (deviceFingerprint) {
            if (!this.deviceFingerprints.has(deviceFingerprint)) {
                this.deviceFingerprints.set(deviceFingerprint, []);
            }
            const users = this.deviceFingerprints.get(deviceFingerprint);
            if (!users.includes(username)) {
                users.push(username);
            }
        }
        
        // Map skin hash to usernames
        if (skinHash) {
            if (!this.skinHashes.has(skinHash)) {
                this.skinHashes.set(skinHash, []);
            }
            const users = this.skinHashes.get(skinHash);
            if (!users.includes(username)) {
                users.push(username);
            }
        }
        
        console.log(`[ALT DETECTOR] Recorded ${username} | Device: ${identifiers.deviceId?.substr(0, 8)}... | Platform: ${identifiers.buildPlatform} | Skin: ${skinHash?.substr(0, 8)}...`);
    }
    
    // Record movement patterns for behavioral analysis
    recordMovement(username, position, rotation, timestamp) {
        if (!this.behavioralProfiles.has(username)) {
            this.behavioralProfiles.set(username, {
                movements: [],
                avgSpeed: 0,
                movementPattern: null
            });
        }
        
        const profile = this.behavioralProfiles.get(username);
        profile.movements.push({
            x: position.x,
            y: position.y,
            z: position.z,
            yaw: rotation?.yaw,
            pitch: rotation?.pitch,
            timestamp
        });
        
        // Keep only last 100 movements
        if (profile.movements.length > 100) {
            profile.movements.shift();
        }
        
        // Calculate average speed
        if (profile.movements.length >= 2) {
            const recent = profile.movements.slice(-10);
            let totalSpeed = 0;
            for (let i = 1; i < recent.length; i++) {
                const prev = recent[i - 1];
                const curr = recent[i];
                const dist = Math.sqrt(
                    Math.pow(curr.x - prev.x, 2) +
                    Math.pow(curr.y - prev.y, 2) +
                    Math.pow(curr.z - prev.z, 2)
                );
                const timeDiff = (curr.timestamp - prev.timestamp) / 1000;
                if (timeDiff > 0) {
                    totalSpeed += dist / timeDiff;
                }
            }
            profile.avgSpeed = totalSpeed / (recent.length - 1);
        }
    }
    
    // Create a composite device fingerprint from multiple weak signals
    createDeviceFingerprint(data) {
        const components = [
            data.deviceId || 'unknown',
            data.buildPlatform?.toString() || 'unknown',
            data.skinId || 'default',
            data.geometryName || 'geometry.humanoid.custom',
            JSON.stringify(data.personaPieces || [])
        ];
        
        return this.hashString(components.join('||'));
    }
    
    // Hash skin pixel data
    hashSkinData(skinData) {
        if (!skinData) return null;
        
        try {
            // For base64 encoded skin data
            let dataStr;
            if (typeof skinData === 'string') {
                dataStr = skinData;
            } else if (Buffer.isBuffer(skinData)) {
                dataStr = skinData.toString('base64');
            } else {
                dataStr = JSON.stringify(skinData);
            }
            
            return this.hashString(dataStr);
        } catch (e) {
            return null;
        }
    }
    
    // Hash persona pieces (marketplace items)
    hashPersonaPieces(pieces) {
        if (!pieces || pieces.length === 0) return null;
        
        try {
            // Sort by piece ID to ensure consistent hash
            const sorted = [...pieces].sort((a, b) => {
                const aId = a.PieceId || a.piece_id || '';
                const bId = b.PieceId || b.piece_id || '';
                return aId.localeCompare(bId);
            });
            
            return this.hashString(JSON.stringify(sorted));
        } catch (e) {
            return null;
        }
    }
    
    // General purpose string hashing (djb2 algorithm)
    hashString(str) {
        if (!str) return null;
        
        let hash = 5381;
        for (let i = 0; i < str.length; i++) {
            hash = ((hash << 5) + hash) + str.charCodeAt(i);
            hash = hash & hash; // Convert to 32-bit integer
        }
        
        return Math.abs(hash).toString(16).padStart(8, '0');
    }
    
    // Find potential alts for a username
    findPotentialAlts(username, threshold = 0.5) {
        const profile = this.playerFingerprints.get(username);
        if (!profile) {
            return { alts: [], confidence: {} };
        }
        
        const suspects = new Map(); // username -> confidence score
        
        // Check device fingerprint matches
        for (const fingerprint of profile.deviceFingerprints) {
            const users = this.deviceFingerprints.get(fingerprint) || [];
            for (const user of users) {
                if (user !== username) {
                    suspects.set(user, (suspects.get(user) || 0) + 0.4); // High weight
                }
            }
        }
        
        // Check skin hash matches
        for (const skinEntry of profile.skinHistory) {
            const users = this.skinHashes.get(skinEntry.hash) || [];
            for (const user of users) {
                if (user !== username) {
                    suspects.set(user, (suspects.get(user) || 0) + 0.3); // Medium weight
                }
            }
        }
        
        // Check device ID matches (if available and consistent)
        if (profile.identifiers.deviceId) {
            for (const [otherUser, otherProfile] of this.playerFingerprints.entries()) {
                if (otherUser !== username && 
                    otherProfile.identifiers.deviceId === profile.identifiers.deviceId) {
                    suspects.set(otherUser, (suspects.get(otherUser) || 0) + 0.5); // Very high weight (but spoofable)
                }
            }
        }
        
        // Check persona piece matches (marketplace purchases)
        if (profile.identifiers.personaHash) {
            for (const [otherUser, otherProfile] of this.playerFingerprints.entries()) {
                if (otherUser !== username && 
                    otherProfile.identifiers.personaHash === profile.identifiers.personaHash &&
                    otherProfile.identifiers.personaHash !== null) {
                    suspects.set(otherUser, (suspects.get(otherUser) || 0) + 0.35); // Good indicator if not default
                }
            }
        }
        
        // Filter by threshold and sort by confidence
        const alts = [];
        const confidence = {};
        
        for (const [user, score] of suspects.entries()) {
            if (score >= threshold) {
                alts.push(user);
                confidence[user] = Math.min(score, 1.0); // Cap at 1.0
            }
        }
        
        alts.sort((a, b) => confidence[b] - confidence[a]);
        
        return { alts, confidence };
    }
    
    // Get detailed report for a username
    getPlayerReport(username) {
        const profile = this.playerFingerprints.get(username);
        if (!profile) {
            return null;
        }
        
        const { alts, confidence } = this.findPotentialAlts(username);
        
        return {
            username,
            firstSeen: new Date(profile.firstSeen).toISOString(),
            lastSeen: new Date(profile.lastSeen).toISOString(),
            totalSightings: profile.sightings.length,
            servers: [...new Set(profile.sightings.map(s => s.server))],
            identifiers: {
                deviceId: profile.identifiers.deviceId,
                buildPlatform: this.getPlatformName(profile.identifiers.buildPlatform),
                skinHash: profile.identifiers.skinHash,
                skinId: profile.identifiers.skinId,
                geometryHash: profile.identifiers.skinGeometryHash,
                personaHash: profile.identifiers.personaHash,
                deviceFingerprint: profile.identifiers.deviceFingerprint
            },
            skinHistory: profile.skinHistory.map(s => ({
                hash: s.hash,
                skinId: s.skinId,
                firstSeen: new Date(s.firstSeen).toISOString()
            })),
            potentialAlts: alts.map(alt => ({
                username: alt,
                confidence: (confidence[alt] * 100).toFixed(1) + '%'
            })),
            recentSightings: profile.sightings.slice(-5).map(s => ({
                server: s.server,
                timestamp: new Date(s.timestamp).toISOString(),
                deviceId: s.deviceId?.substr(0, 12) + '...'
            }))
        };
    }
    
    // Get platform name from integer
    getPlatformName(platform) {
        const platforms = {
            0: 'Unknown',
            1: 'Android',
            2: 'iOS',
            3: 'OSX',
            4: 'FireOS',
            5: 'GearVR',
            6: 'HoloLens',
            7: 'Windows 10',
            8: 'Windows 32-bit',
            9: 'Dedicated Server',
            10: 'tvOS',
            11: 'PlayStation',
            12: 'Nintendo Switch',
            13: 'Xbox',
            14: 'Windows Phone'
        };
        return platforms[platform] || `Unknown (${platform})`;
    }
    
    // Export all data for analysis
    exportData() {
        return {
            totalPlayers: this.playerFingerprints.size,
            totalDeviceFingerprints: this.deviceFingerprints.size,
            totalSkinHashes: this.skinHashes.size,
            players: Array.from(this.playerFingerprints.entries()).map(([name, profile]) => ({
                username: name,
                firstSeen: new Date(profile.firstSeen).toISOString(),
                lastSeen: new Date(profile.lastSeen).toISOString(),
                sightings: profile.sightings.length,
                deviceFingerprint: profile.identifiers.deviceFingerprint,
                skinHash: profile.identifiers.skinHash,
                buildPlatform: this.getPlatformName(profile.identifiers.buildPlatform)
            })),
            deviceClusters: Array.from(this.deviceFingerprints.entries())
                .filter(([_, users]) => users.length > 1)
                .map(([fingerprint, users]) => ({
                    fingerprint,
                    usernames: users,
                    count: users.length
                })),
            skinClusters: Array.from(this.skinHashes.entries())
                .filter(([_, users]) => users.length > 1)
                .map(([hash, users]) => ({
                    skinHash: hash,
                    usernames: users,
                    count: users.length
                }))
        };
    }
}

// ================================
// LIFEBOAT SCANNER
// ================================
class LifeboatScanner {
    constructor() {
        this.client = null;
        this.isConnected = false;
        this.currentServer = null; // null = lobby, number = sm#
        this.position = { x: 0, y: 0, z: 0 };
        this.playersOnServer = new Map(); // runtime_id -> { name, x, y, z }
        this.db = new PlayerDatabase();
        this.altDetector = new AltDetector();
        
        // Scan state
        this.isScanning = false;
        this.scanMode = null; // 'find', 'logall'
        this.targetPlayers = []; // Players to find (lowercase)
        this.originalTargets = []; // Original search terms
        this.foundTargets = []; // Array of found targets
        this.continuousScan = false;
        this.scanCallback = null;
        
        // Server tracking
        this.consecutiveFailures = 0;
        this.maxSmFound = 0;
        this.serversScanned = [];
        this.allPlayersLog = [];
    }
    
    // Connect to Lifeboat
    async connect() {
        return new Promise((resolve, reject) => {
            if (this.isConnected) {
                resolve();
                return;
            }
            
            console.log('[SCANNER] Connecting to Lifeboat...');
            
            this.client = bedrock.createClient({
                host: CONFIG.LIFEBOAT_HOST,
                port: CONFIG.LIFEBOAT_PORT,
                version: CONFIG.MC_VERSION,
                skipPing: true
            });
            
            this.client.on('start_game', (packet) => {
                this.position = {
                    x: packet.player_position?.x || 0,
                    y: packet.player_position?.y || 0,
                    z: packet.player_position?.z || 0
                };
                this.checkIfInLobby();
            });
            
            this.client.on('spawn', () => {
                this.isConnected = true;
                console.log('[SCANNER] Connected and spawned!');
                resolve();
            });
            
            // Track players on server
            this.client.on('add_player', (packet) => {
                const playerData = {
                    name: packet.username,
                    x: packet.position?.x,
                    y: packet.position?.y,
                    z: packet.position?.z,
                    uuid: packet.uuid,
                    skin: packet.skin,
                    deviceId: packet.device_id,
                    buildPlatform: packet.build_platform
                };
                
                // Calculate device fingerprint for this player
                playerData.deviceFingerprint = this.altDetector.createDeviceFingerprint({
                    deviceId: packet.device_id,
                    buildPlatform: packet.build_platform,
                    skinId: packet.skin?.SkinId || packet.skin?.skin_id,
                    geometryName: packet.skin?.GeometryName,
                    personaPieces: packet.skin?.PersonaPieces
                });
                
                this.playersOnServer.set(packet.runtime_id, playerData);
                
                // Update database
                if (this.currentServer !== null) {
                    this.db.update(packet.username, `sm${this.currentServer}`, 
                        playerData.x, playerData.y, playerData.z);
                    
                    // Record to alt detector
                    this.altDetector.recordPlayer(packet, `sm${this.currentServer}`);
                }
                
                // Check if this matches any target players (name or device)
                if (this.targetPlayers.length > 0) {
                    this.checkPlayerMatch(packet.username);
                }
            });
            
            // Track player movement
            this.client.on('move_player', (packet) => {
                // Update our position
                if (this.position.x < CONFIG.LOBBY_COORD_THRESHOLD && 
                    packet.position?.x > CONFIG.LOBBY_COORD_THRESHOLD) {
                    // We just transferred to a game server!
                    this.position = {
                        x: packet.position.x,
                        y: packet.position.y,
                        z: packet.position.z
                    };
                }
                
                // Update tracked player positions
                const player = this.playersOnServer.get(packet.runtime_id);
                if (player && packet.position) {
                    player.x = packet.position.x;
                    player.y = packet.position.y;
                    player.z = packet.position.z;
                    
                    // Record movement for behavioral analysis
                    this.altDetector.recordMovement(
                        player.name,
                        packet.position,
                        { yaw: packet.yaw, pitch: packet.pitch },
                        Date.now()
                    );
                }
            });
            
            // Track player disconnects
            this.client.on('player_list', (packet) => {
                if (packet.records?.type === 'remove') {
                    // Players left - would need to match by UUID
                }
            });
            
            // Watch for server messages (out of rotation, etc.)
            this.client.on('text', (packet) => {
                const msg = packet.message || '';
                this.handleServerMessage(msg);
            });
            
            this.client.on('error', (err) => {
                if (!err.message.includes('Missing characters')) {
                    console.error('[SCANNER] Error:', err.message);
                }
            });
            
            this.client.on('disconnect', (packet) => {
                console.log('[SCANNER] Disconnected:', packet.message || 'Unknown reason');
                this.isConnected = false;
                this.client = null;
            });
            
            // Timeout
            setTimeout(() => {
                if (!this.isConnected) {
                    reject(new Error('Connection timeout'));
                }
            }, 30000);
        });
    }
    
    // Check if a player name matches any of our targets
    // Uses: exact name match, fuzzy name match, AND device fingerprint matching from past data
    checkPlayerMatch(playerName) {
        const nameLower = playerName.toLowerCase();
        let matchFound = false;
        let matchType = null;
        let targetIndex = -1;
        
        // Check exact name matches first
        for (let i = 0; i < this.targetPlayers.length; i++) {
            const target = this.targetPlayers[i];
            
            if (nameLower === target) {
                matchFound = true;
                matchType = 'exact';
                targetIndex = i;
                break;
            }
        }
        
        // If no exact match, check fuzzy name matches
        if (!matchFound) {
            for (let i = 0; i < this.targetPlayers.length; i++) {
                const target = this.targetPlayers[i];
                
                if (areNamesSimilar(playerName, target, CONFIG.FUZZY_MATCH_THRESHOLD)) {
                    matchFound = true;
                    matchType = 'similar';
                    targetIndex = i;
                    break;
                }
            }
        }
        
        // If still no match, check device data against previously logged targets
        // This finds alts: searching for "John" finds "Johnny123" if same device
        if (!matchFound) {
            const currentPlayer = Array.from(this.playersOnServer.values())
                .find(p => p.name.toLowerCase() === nameLower);
            
            if (currentPlayer && currentPlayer.uuid) {
                for (let i = 0; i < this.targetPlayers.length; i++) {
                    const target = this.targetPlayers[i];
                    const targetProfile = this.altDetector.playerFingerprints.get(target);
                    
                    if (targetProfile && targetProfile.identifiers.deviceId) {
                        // Check if device ID matches
                        if (currentPlayer.uuid === targetProfile.identifiers.deviceId) {
                            matchFound = true;
                            matchType = 'device_alt';
                            targetIndex = i;
                            console.log(`[SCANNER] 🎯 Found device match: ${playerName} is on ${target}'s device!`);
                            break;
                        }
                        
                        // Also check device fingerprint (composite)
                        if (targetProfile.identifiers.deviceFingerprint && currentPlayer.deviceFingerprint) {
                            if (currentPlayer.deviceFingerprint === targetProfile.identifiers.deviceFingerprint) {
                                matchFound = true;
                                matchType = 'device_fingerprint_alt';
                                targetIndex = i;
                                console.log(`[SCANNER] 🎯 Found fingerprint match: ${playerName} matches ${target}'s device fingerprint!`);
                                break;
                            }
                        }
                    }
                }
            }
        }
        
        // If we found any kind of match, record it
        if (matchFound) {
            const originalTarget = this.originalTargets[targetIndex];
            
            console.log(`[SCANNER] 🎯 Found ${matchType} match: ${playerName} (searching for ${originalTarget}) on sm${this.currentServer}!`);
            
            this.recordFoundTarget(playerName, originalTarget, matchType);
            return;
        }
        
        // No match found - not the target or their alts
    }
    
    // Record a found target
    recordFoundTarget(playerName, searchedFor, matchType) {
        const player = Array.from(this.playersOnServer.values())
            .find(p => p.name.toLowerCase() === playerName.toLowerCase());
        
        if (!player) return;
        
        // Check if we already found this exact player
        const alreadyFound = this.foundTargets.some(
            f => f.name.toLowerCase() === playerName.toLowerCase() && 
                 f.server === this.currentServer
        );
        
        if (!alreadyFound) {
            this.foundTargets.push({
                name: player.name,
                searchedFor,
                matchType,
                server: this.currentServer,
                x: player.x,
                y: player.y,
                z: player.z,
                firstSeen: Date.now()
            });
        }
    }
    
    // Check if we're in lobby based on position
    checkIfInLobby() {
        if (this.position.x < CONFIG.LOBBY_COORD_THRESHOLD || 
            this.position.z < CONFIG.LOBBY_COORD_THRESHOLD) {
            this.currentServer = null;
        }
    }
    
    // Handle server messages
    handleServerMessage(msg) {
        // Check for out of rotation message
        if (msg.toLowerCase().includes('out of rotation') || 
            msg.toLowerCase().includes('not available') ||
            msg.toLowerCase().includes('server not found') ||
            msg.toLowerCase().includes('invalid server')) {
            console.log(`[SCANNER] Server sm${this.pendingTransfer} is out of rotation`);
            this.lastTransferFailed = true;
        }
        
        // Check for successful transfer
        if (msg.includes('Survival Mode') && this.pendingTransfer) {
            console.log(`[SCANNER] Transferred to sm${this.pendingTransfer}`);
            this.currentServer = this.pendingTransfer;
            this.pendingTransfer = null;
            this.consecutiveFailures = 0;
        }
    }
    
    // Transfer to a specific SM server
    async transferTo(smNumber) {
        return new Promise((resolve) => {
            console.log(`[SCANNER] Transferring to sm${smNumber}...`);
            
            this.pendingTransfer = smNumber;
            this.lastTransferFailed = false;
            this.playersOnServer.clear();
            
            // Send transfer command
            this.client.queue('text', {
                type: 'chat',
                needs_translation: false,
                source_name: this.client.profile?.name || 'Player',
                xuid: this.client.profile?.xuid || '',
                platform_chat_id: '',
                message: `/transfer sm${smNumber}`,
                filtered_message: ''
            });
            
            // Wait for transfer to complete
            setTimeout(() => {
                // Check if we transferred successfully
                if (this.position.x > CONFIG.LOBBY_COORD_THRESHOLD && 
                    this.position.z > CONFIG.LOBBY_COORD_THRESHOLD) {
                    this.currentServer = smNumber;
                    this.consecutiveFailures = 0;
                    if (smNumber > this.maxSmFound) {
                        this.maxSmFound = smNumber;
                    }
                    resolve({ success: true, server: smNumber });
                } else if (this.lastTransferFailed) {
                    this.consecutiveFailures++;
                    resolve({ success: false, reason: 'out_of_rotation' });
                } else {
                    // Might still be in lobby
                    this.consecutiveFailures++;
                    resolve({ success: false, reason: 'unknown' });
                }
            }, CONFIG.TRANSFER_WAIT);
        });
    }
    
    // Go back to lobby
    async goToLobby() {
        return new Promise((resolve) => {
            console.log('[SCANNER] Returning to lobby...');
            
            this.client.queue('text', {
                type: 'chat',
                needs_translation: false,
                source_name: this.client.profile?.name || 'Player',
                xuid: this.client.profile?.xuid || '',
                platform_chat_id: '',
                message: '/hub',
                filtered_message: ''
            });
            
            setTimeout(() => {
                this.currentServer = null;
                this.playersOnServer.clear();
                resolve();
            }, CONFIG.TRANSFER_WAIT);
        });
    }
    
    // Get players currently on the server
    getPlayersOnCurrentServer() {
        return Array.from(this.playersOnServer.values());
    }
    
    // Scan a single server
    async scanServer(smNumber) {
        const result = await this.transferTo(smNumber);
        
        if (!result.success) {
            return {
                server: smNumber,
                success: false,
                reason: result.reason,
                players: []
            };
        }
        
        // Wait to collect player data
        await this.sleep(CONFIG.TIME_PER_SERVER);
        
        const players = this.getPlayersOnCurrentServer();
        
        console.log(`[SCANNER] sm${smNumber}: ${players.length} players found`);
        
        return {
            server: smNumber,
            success: true,
            players: players.map(p => ({
                name: p.name,
                x: p.x?.toFixed(1),
                y: p.y?.toFixed(1),
                z: p.z?.toFixed(1)
            }))
        };
    }
    
    // Main scan loop
    async startScan(options = {}) {
        const {
            mode = 'logall',        // 'find' or 'logall'
            targets = [],           // Player names to find
            continuous = false,     // Keep cycling?
            startSm = CONFIG.START_SM,
            callback = null         // Progress callback
        } = options;
        
        if (this.isScanning) {
            return { error: 'Scan already in progress' };
        }
        
        this.isScanning = true;
        this.scanMode = mode;
        this.originalTargets = targets;
        this.targetPlayers = targets.map(t => t.toLowerCase().trim());
        this.continuousScan = continuous;
        this.scanCallback = callback;
        this.foundTargets = [];
        this.allPlayersLog = [];
        this.serversScanned = [];
        this.consecutiveFailures = 0;
        
        console.log(`[SCANNER] Starting scan - Mode: ${mode}, Targets: ${targets.join(', ') || 'none'}, Continuous: ${continuous}`);
        
        // Connect if not connected
        if (!this.isConnected) {
            try {
                await this.connect();
            } catch (e) {
                this.isScanning = false;
                return { error: `Connection failed: ${e.message}` };
            }
        }
        
        // If in find mode, collect last known locations for priority checking
        const priorityServers = new Set();
        if (mode === 'find' && targets.length > 0) {
            console.log('[SCANNER] Checking last known locations for targets...');
            for (const target of targets) {
                const lastSeen = this.db.find(target.toLowerCase());
                if (lastSeen && lastSeen.server) {
                    // Extract SM number from "sm21" format
                    const smMatch = lastSeen.server.match(/sm(\d+)/);
                    if (smMatch) {
                        const smNum = parseInt(smMatch[1]);
                        priorityServers.add(smNum);
                        console.log(`[SCANNER] ${target} was last seen on ${lastSeen.server} - will check first`);
                    }
                }
            }
        }
        
        let currentSm = startSm;
        let cycleCount = 0;
        
        // Main scan loop
        while (this.isScanning) {
            cycleCount++;
            console.log(`[SCANNER] === Cycle ${cycleCount} ===`);
            
            // On first cycle, check priority servers first (last known locations)
            if (cycleCount === 1 && priorityServers.size > 0) {
                console.log(`[SCANNER] Checking ${priorityServers.size} priority server(s) first...`);
                
                for (const prioritySm of Array.from(priorityServers).sort((a, b) => a - b)) {
                    if (!this.isScanning) break;
                    
                    console.log(`[SCANNER] Priority check: sm${prioritySm}`);
                    const result = await this.scanServer(prioritySm);
                    this.serversScanned.push(result);
                    
                    if (result.success) {
                        // Log all players
                        for (const player of result.players) {
                            this.allPlayersLog.push({
                                ...player,
                                server: `sm${prioritySm}`,
                                timestamp: new Date().toISOString()
                            });
                        }
                        
                        // Check if we found targets
                        if (mode === 'find' && this.foundTargets.length > 0) {
                            console.log(`[SCANNER] Confirming target presence (${CONFIG.PLAYER_CONFIRM_TIME}ms)...`);
                            await this.sleep(CONFIG.PLAYER_CONFIRM_TIME);
                            
                            const currentPlayers = this.getPlayersOnCurrentServer()
                                .map(p => p.name.toLowerCase());
                            
                            const confirmedTargets = this.foundTargets.filter(target =>
                                currentPlayers.includes(target.name.toLowerCase())
                            );
                            
                            if (confirmedTargets.length > 0) {
                                console.log(`[SCANNER] ✅ ${confirmedTargets.length} target(s) confirmed on priority server!`);
                                this.isScanning = false;
                                
                                if (callback) {
                                    callback({
                                        type: 'found',
                                        targets: confirmedTargets
                                    });
                                }
                                
                                return {
                                    success: true,
                                    mode: 'find',
                                    found: confirmedTargets,
                                    serversScanned: this.serversScanned.length
                                };
                            } else {
                                console.log(`[SCANNER] Targets left priority server, continuing search...`);
                                this.foundTargets = [];
                            }
                        }
                        
                        // Progress callback
                        if (callback) {
                            callback({
                                type: 'progress',
                                server: prioritySm,
                                playersFound: result.players.length,
                                totalServers: this.serversScanned.length,
                                foundSoFar: this.foundTargets.length
                            });
                        }
                    }
                    
                    // Return to lobby before next transfer
                    await this.goToLobby();
                    await this.sleep(1000);
                }
                
                console.log('[SCANNER] Priority servers checked, starting normal cycle...');
            }
            
            currentSm = startSm;
            this.consecutiveFailures = 0;
            
            while (this.isScanning) {
                // Skip servers we already checked in priority phase
                if (cycleCount === 1 && priorityServers.has(currentSm)) {
                    console.log(`[SCANNER] Skipping sm${currentSm} (already checked as priority)`);
                    currentSm++;
                    continue;
                }
                
                // Check for too many consecutive failures (end of SM range)
                if (this.consecutiveFailures >= CONFIG.MAX_CONSECUTIVE_FAILURES) {
                    console.log(`[SCANNER] ${CONFIG.MAX_CONSECUTIVE_FAILURES} consecutive failures - reached end of SM range`);
                    break;
                }
                
                // Scan this server
                const result = await this.scanServer(currentSm);
                this.serversScanned.push(result);
                
                if (result.success) {
                    // Log all players
                    for (const player of result.players) {
                        this.allPlayersLog.push({
                            ...player,
                            server: `sm${currentSm}`,
                            timestamp: new Date().toISOString()
                        });
                    }
                    
                    // Check if we found targets
                    if (mode === 'find' && this.foundTargets.length > 0) {
                        // Wait for confirmation
                        console.log(`[SCANNER] Confirming target presence (${CONFIG.PLAYER_CONFIRM_TIME}ms)...`);
                        await this.sleep(CONFIG.PLAYER_CONFIRM_TIME);
                        
                        // Check if any found players are still on server
                        const currentPlayers = this.getPlayersOnCurrentServer()
                            .map(p => p.name.toLowerCase());
                        
                        const confirmedTargets = this.foundTargets.filter(target =>
                            currentPlayers.includes(target.name.toLowerCase())
                        );
                        
                        if (confirmedTargets.length > 0) {
                            console.log(`[SCANNER] ✅ ${confirmedTargets.length} target(s) confirmed!`);
                            this.isScanning = false;
                            
                            // Callback with result
                            if (callback) {
                                callback({
                                    type: 'found',
                                    targets: confirmedTargets
                                });
                            }
                            
                            return {
                                success: true,
                                mode: 'find',
                                found: confirmedTargets,
                                serversScanned: this.serversScanned.length
                            };
                        } else {
                            console.log(`[SCANNER] Targets left server, continuing search...`);
                            this.foundTargets = [];
                        }
                    }
                    
                    // Progress callback
                    if (callback) {
                        callback({
                            type: 'progress',
                            server: currentSm,
                            playersFound: result.players.length,
                            totalServers: this.serversScanned.length,
                            foundSoFar: this.foundTargets.length
                        });
                    }
                }
                
                // Move to next server
                currentSm++;
                
                // Return to lobby before next transfer
                await this.goToLobby();
                await this.sleep(1000);
            }
            
            // End of cycle
            console.log(`[SCANNER] Cycle ${cycleCount} complete. Scanned ${this.serversScanned.length} servers.`);
            
            // If not continuous, stop here
            if (!continuous) {
                break;
            }
            
            // If finding a player and not found yet, continue
            if (mode === 'find' && this.foundTargets.length === 0) {
                console.log(`[SCANNER] Targets not found, starting new cycle...`);
                await this.sleep(5000); // Brief pause between cycles
            } else if (mode !== 'find') {
                // logall mode - one cycle is enough unless continuous
                break;
            }
        }
        
        this.isScanning = false;
        this.db.save();
        this.altDetector.save(); // Save fingerprint data
        
        return {
            success: true,
            mode,
            serversScanned: this.serversScanned.length,
            totalPlayers: this.allPlayersLog.length,
            maxSmFound: this.maxSmFound,
            found: this.foundTargets
        };
    }
    
    // Stop scanning
    stopScan() {
        console.log('[SCANNER] Stopping scan...');
        this.isScanning = false;
    }
    
    // Get all logged players
    getAllPlayersLog() {
        return this.allPlayersLog;
    }
    
    // Disconnect
    disconnect() {
        if (this.client) {
            this.client.close();
            this.client = null;
            this.isConnected = false;
        }
    }
    
    sleep(ms) {
        return new Promise(resolve => setTimeout(resolve, ms));
    }
}

// ================================
// DISCORD BOT
// ================================
class DiscordBot {
    constructor() {
        this.client = new Client({
            intents: [
                GatewayIntentBits.Guilds,
                GatewayIntentBits.GuildMessages
            ]
        });
        
        this.scanner = new LifeboatScanner();
        this.setupCommands();
    }
    
    setupCommands() {
        this.client.once('ready', async () => {
            console.log(`[DISCORD] Logged in as ${this.client.user.tag}`);
            
            // Register slash commands
            const commands = [
                {
                    name: 'find',
                    description: 'Find player(s) on Lifeboat SM servers',
                    options: [
                        {
                            name: 'players',
                            description: 'Player name(s) to find (comma separated, case insensitive)',
                            type: 3, // STRING
                            required: true
                        },
                        {
                            name: 'continuous',
                            description: 'Keep searching until found?',
                            type: 5, // BOOLEAN
                            required: false
                        }
                    ]
                },
                {
                    name: 'logall',
                    description: 'Log all players on all SM servers',
                    options: [
                        {
                            name: 'continuous',
                            description: 'Keep cycling through servers?',
                            type: 5,
                            required: false
                        }
                    ]
                },
                {
                    name: 'stop',
                    description: 'Stop the current scan'
                },
                {
                    name: 'status',
                    description: 'Get scanner status'
                },
                {
                    name: 'lastseen',
                    description: 'Check when a player was last seen (supports partial names)',
                    options: [
                        {
                            name: 'player',
                            description: 'Player name to look up (case insensitive)',
                            type: 3,
                            required: true
                        }
                    ]
                },
                {
                    name: 'lastsm',
                    description: 'Quick check - what SM was a player last seen on?',
                    options: [
                        {
                            name: 'player',
                            description: 'Player name to look up',
                            type: 3,
                            required: true
                        }
                    ]
                },
                {
                    name: 'check',
                    description: 'Check a specific SM server and list all players',
                    options: [
                        {
                            name: 'server',
                            description: 'SM server number (e.g. 1 for sm1, 21 for sm21)',
                            type: 4, // INTEGER
                            required: true
                        }
                    ]
                },
                {
                    name: 'alts',
                    description: 'Find potential alt accounts of a player',
                    options: [
                        {
                            name: 'player',
                            description: 'Player name to check for alts',
                            type: 3,
                            required: true
                        },
                        {
                            name: 'threshold',
                            description: 'Confidence threshold (0.0-1.0, default 0.5)',
                            type: 10, // NUMBER
                            required: false
                        }
                    ]
                },
                {
                    name: 'fingerprint',
                    description: 'Get detailed device fingerprint for a player',
                    options: [
                        {
                            name: 'player',
                            description: 'Player name to get fingerprint for',
                            type: 3,
                            required: true
                        }
                    ]
                },
                {
                    name: 'export',
                    description: 'Export all alt detection data to a file'
                }
            ];
            
            try {
                await this.client.application.commands.set(commands);
                console.log('[DISCORD] Slash commands registered!');
            } catch (e) {
                console.error('[DISCORD] Failed to register commands:', e);
            }
        });
        
        // Handle slash commands
        this.client.on('interactionCreate', async (interaction) => {
            if (!interaction.isCommand()) return;
            
            const { commandName, options } = interaction;
            
            try {
                switch (commandName) {
                    case 'find':
                        await this.handleFind(interaction, options);
                        break;
                    case 'logall':
                        await this.handleLogAll(interaction, options);
                        break;
                    case 'stop':
                        await this.handleStop(interaction);
                        break;
                    case 'status':
                        await this.handleStatus(interaction);
                        break;
                    case 'lastseen':
                        await this.handleLastSeen(interaction, options);
                        break;
                    case 'lastsm':
                        await this.handleLastSm(interaction, options);
                        break;
                    case 'check':
                        await this.handleCheck(interaction, options);
                        break;
                    case 'alts':
                        await this.handleAlts(interaction, options);
                        break;
                    case 'fingerprint':
                        await this.handleFingerprint(interaction, options);
                        break;
                    case 'export':
                        await this.handleExport(interaction);
                        break;
                }
            } catch (e) {
                console.error('[DISCORD] Command error:', e);
                const reply = interaction.replied || interaction.deferred
                    ? interaction.followUp
                    : interaction.reply;
                await reply.call(interaction, { 
                    content: `Error: ${e.message}`, 
                    ephemeral: true 
                });
            }
        });
    }
    
    async handleFind(interaction, options) {
        const playersInput = options.getString('players');
        const continuous = options.getBoolean('continuous') ?? true; // Default to continuous for find
        
        // Split by comma and clean up names (trim, remove empty)
        const targets = playersInput
            .split(',')
            .map(p => p.trim())
            .filter(p => p.length > 0);
        
        if (targets.length === 0) {
            await interaction.reply({ 
                content: 'Please provide at least one player name!', 
                ephemeral: true 
            });
            return;
        }
        
        await interaction.reply({
            embeds: [new EmbedBuilder()
                .setTitle('🔍 Player Search Started')
                .setDescription(`Searching for: **${targets.join(', ')}**\n\n*Note: Search is case-insensitive and will find similar names*`)
                .addFields(
                    { name: 'Mode', value: continuous ? 'Continuous (until found)' : 'Single cycle', inline: true },
                    { name: 'Targets', value: `${targets.length}`, inline: true }
                )
                .setColor(0x00AE86)
                .setTimestamp()
            ]
        });
        
        // Start scan in background
        this.scanner.startScan({
            mode: 'find',
            targets,
            continuous,
            callback: async (update) => {
                if (update.type === 'found') {
                    const embeds = [];
                    
                    for (const target of update.targets) {
                        const matchTypeText = target.matchType === 'exact' 
                            ? '✅ Exact match' 
                            : `⚠️ Similar name (searched for: ${target.searchedFor})`;
                        
                        embeds.push(new EmbedBuilder()
                            .setTitle(`🎯 Player Found!`)
                            .setDescription(`**${target.name}**`)
                            .addFields(
                                { name: 'Server', value: `sm${target.server}`, inline: true },
                                { name: 'Coordinates', value: `${target.x?.toFixed(1)}, ${target.y?.toFixed(1)}, ${target.z?.toFixed(1)}`, inline: true },
                                { name: 'Match Type', value: matchTypeText, inline: false }
                            )
                            .setColor(target.matchType === 'exact' ? 0x00FF00 : 0xFFAA00)
                            .setTimestamp()
                        );
                    }
                    
                    await interaction.followUp({ embeds });
                    
                } else if (update.type === 'progress' && update.server % 10 === 0) {
                    // Progress update every 10 servers
                    let progressMsg = `📊 Progress: Scanned ${update.totalServers} servers (currently on sm${update.server})`;
                    if (update.foundSoFar > 0) {
                        progressMsg += `\n🎯 Found ${update.foundSoFar} potential match(es), confirming...`;
                    }
                    
                    await interaction.followUp({
                        content: progressMsg,
                        ephemeral: true
                    });
                }
            }
        }).then(async (result) => {
            if (result.found && result.found.length === 0 && result.success) {
                await interaction.followUp({
                    embeds: [new EmbedBuilder()
                        .setTitle('Search Complete')
                        .setDescription(`Player(s) **${targets.join(', ')}** not found.`)
                        .addFields(
                            { name: 'Servers Scanned', value: `${result.serversScanned}`, inline: true }
                        )
                        .setColor(0xFF6600)
                        .setTimestamp()
                    ]
                });
            }
        });
    }
    
    async handleLogAll(interaction, options) {
        const continuous = options.getBoolean('continuous') ?? false;
        
        await interaction.reply({
            embeds: [new EmbedBuilder()
                .setTitle('📋 Logging All Players')
                .setDescription('Scanning all SM servers...')
                .addFields(
                    { name: 'Mode', value: continuous ? 'Continuous cycling' : 'Single cycle', inline: true }
                )
                .setColor(0x00AE86)
                .setTimestamp()
            ]
        });
        
        const result = await this.scanner.startScan({
            mode: 'logall',
            continuous,
            callback: async (update) => {
                if (update.type === 'progress' && update.server % 10 === 0) {
                    await interaction.followUp({
                        content: `📊 Progress: sm${update.server} - ${update.playersFound} players (Total servers: ${update.totalServers})`,
                        ephemeral: true
                    });
                }
            }
        });
        
        if (result.success) {
            const allPlayers = this.scanner.getAllPlayersLog();
            
            // Create summary embed
            const embed = new EmbedBuilder()
                .setTitle('📋 Scan Complete')
                .addFields(
                    { name: 'Servers Scanned', value: `${result.serversScanned}`, inline: true },
                    { name: 'Total Players', value: `${result.totalPlayers}`, inline: true },
                    { name: 'Highest SM', value: `sm${result.maxSmFound}`, inline: true }
                )
                .setColor(0x00FF00)
                .setTimestamp();
            
            // Create text file with all players
            if (!fs.existsSync(CONFIG.LOG_DIR)) {
                fs.mkdirSync(CONFIG.LOG_DIR, { recursive: true });
            }
            
            const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
            const filename = `${CONFIG.LOG_DIR}/players_${timestamp}.txt`;
            
            let fileContent = `Lifeboat SM Player Log\n`;
            fileContent += `Generated: ${new Date().toISOString()}\n`;
            fileContent += `Servers Scanned: ${result.serversScanned}\n`;
            fileContent += `Total Players: ${result.totalPlayers}\n`;
            fileContent += `${'='.repeat(50)}\n\n`;
            
            // Group by server
            const byServer = {};
            for (const player of allPlayers) {
                if (!byServer[player.server]) {
                    byServer[player.server] = [];
                }
                byServer[player.server].push(player);
            }
            
            for (const [server, players] of Object.entries(byServer).sort()) {
                fileContent += `\n[${server}] - ${players.length} players\n`;
                fileContent += '-'.repeat(30) + '\n';
                for (const p of players) {
                    fileContent += `  ${p.name} @ (${p.x}, ${p.y}, ${p.z})\n`;
                }
            }
            
            fs.writeFileSync(filename, fileContent);
            
            const attachment = new AttachmentBuilder(filename, { name: 'players.txt' });
            
            await interaction.followUp({
                embeds: [embed],
                files: [attachment]
            });
        }
    }
    
    async handleStop(interaction) {
        this.scanner.stopScan();
        await interaction.reply({
            embeds: [new EmbedBuilder()
                .setTitle('⏹️ Scan Stopped')
                .setDescription('The current scan has been stopped.')
                .setColor(0xFF0000)
                .setTimestamp()
            ]
        });
    }
    
    async handleStatus(interaction) {
        const embed = new EmbedBuilder()
            .setTitle('📊 Scanner Status')
            .addFields(
                { name: 'Connected', value: this.scanner.isConnected ? '✅ Yes' : '❌ No', inline: true },
                { name: 'Scanning', value: this.scanner.isScanning ? '✅ Yes' : '❌ No', inline: true },
                { name: 'Current Server', value: this.scanner.currentServer ? `sm${this.scanner.currentServer}` : 'Lobby', inline: true },
                { name: 'Scan Mode', value: this.scanner.scanMode || 'None', inline: true },
                { name: 'Servers This Session', value: `${this.scanner.serversScanned.length}`, inline: true },
                { name: 'Max SM Found', value: `sm${this.scanner.maxSmFound || '?'}`, inline: true }
            )
            .setColor(this.scanner.isScanning ? 0x00AE86 : 0x808080)
            .setTimestamp();
        
        if (this.scanner.targetPlayers.length > 0) {
            embed.addFields({
                name: 'Current Targets',
                value: this.scanner.originalTargets.join(', '),
                inline: false
            });
        }
        
        await interaction.reply({ embeds: [embed] });
    }
    
    async handleLastSeen(interaction, options) {
        const playerName = options.getString('player').trim();
        
        // Try exact match first
        let sighting = this.scanner.db.find(playerName);
        
        // If not found, try fuzzy matching
        if (!sighting) {
            const allNames = this.scanner.db.getAllNames();
            const matches = findSimilarNames(playerName, allNames, CONFIG.FUZZY_MATCH_THRESHOLD);
            
            if (matches.length > 0) {
                // Get the best match
                sighting = this.scanner.db.find(matches[0].name);
                
                if (matches.length > 1) {
                    // Multiple matches found
                    const embed = new EmbedBuilder()
                        .setTitle('🔍 Multiple Similar Names Found')
                        .setDescription(`Found ${matches.length} similar names for "${playerName}":`)
                        .addFields(
                            matches.slice(0, 10).map(m => {
                                const s = this.scanner.db.find(m.name);
                                return {
                                    name: s.name,
                                    value: `Server: ${s.server} | ${this.formatTimeAgo(s.timestamp)}`,
                                    inline: false
                                };
                            })
                        )
                        .setColor(0x00AE86)
                        .setTimestamp();
                    
                    if (matches.length > 10) {
                        embed.setFooter({ text: `...and ${matches.length - 10} more` });
                    }
                    
                    await interaction.reply({ embeds: [embed] });
                    return;
                }
            }
        }
        
        if (sighting) {
            const timeAgo = this.formatTimeAgo(sighting.timestamp);
            const matchNote = sighting.name.toLowerCase() !== playerName.toLowerCase()
                ? `\n*Showing results for: ${sighting.name}*`
                : '';
            
            const embed = new EmbedBuilder()
                .setTitle(`👤 ${sighting.name}`)
                .setDescription(matchNote || null)
                .addFields(
                    { name: 'Last Server', value: sighting.server, inline: true },
                    { name: 'Last Seen', value: timeAgo, inline: true },
                    { name: 'Coordinates', value: `${sighting.x?.toFixed(1)}, ${sighting.y?.toFixed(1)}, ${sighting.z?.toFixed(1)}`, inline: true }
                )
                .setColor(0x00AE86)
                .setTimestamp();
            
            await interaction.reply({ embeds: [embed] });
        } else {
            await interaction.reply({
                content: `Player **${playerName}** has not been seen yet (no similar names found either).`,
                ephemeral: true
            });
        }
    }
    
    async handleLastSm(interaction, options) {
        const playerName = options.getString('player').trim();
        
        // Try exact match
        let sighting = this.scanner.db.find(playerName);
        
        // Try fuzzy if not found
        if (!sighting) {
            const allNames = this.scanner.db.getAllNames();
            const matches = findSimilarNames(playerName, allNames, CONFIG.FUZZY_MATCH_THRESHOLD);
            if (matches.length > 0) {
                sighting = this.scanner.db.find(matches[0].name);
            }
        }
        
        if (sighting) {
            const timeAgo = this.formatTimeAgo(sighting.timestamp);
            await interaction.reply({
                content: `**${sighting.name}** was last seen on **${sighting.server}** (${timeAgo})`,
                ephemeral: false
            });
        } else {
            await interaction.reply({
                content: `Player **${playerName}** has not been seen yet.`,
                ephemeral: true
            });
        }
    }
    
    async handleCheck(interaction, options) {
        const smNumber = options.getInteger('server');
        
        if (smNumber < 1 || smNumber > 200) {
            await interaction.reply({ 
                content: 'Please provide a valid SM number (1-200)', 
                ephemeral: true 
            });
            return;
        }
        
        await interaction.reply({
            embeds: [new EmbedBuilder()
                .setTitle(`🔍 Checking sm${smNumber}...`)
                .setDescription('Connecting and scanning server...')
                .setColor(0x00AE86)
                .setTimestamp()
            ]
        });
        
        try {
            // Connect if not connected
            if (!this.scanner.isConnected) {
                await this.scanner.connect();
            }
            
            // Go to lobby first if on another server
            if (this.scanner.currentServer !== null) {
                await this.scanner.goToLobby();
                await this.scanner.sleep(1000);
            }
            
            // Scan the specific server
            const result = await this.scanner.scanServer(smNumber);
            
            if (!result.success) {
                await interaction.editReply({
                    embeds: [new EmbedBuilder()
                        .setTitle(`❌ sm${smNumber} Unavailable`)
                        .setDescription(result.reason === 'out_of_rotation' 
                            ? 'This server is out of rotation or offline.'
                            : 'Could not connect to this server.')
                        .setColor(0xFF0000)
                        .setTimestamp()
                    ]
                });
                return;
            }
            
            const players = result.players;
            
            // Build player list
            let playerList = '';
            if (players.length === 0) {
                playerList = '*No players found*';
            } else if (players.length <= 25) {
                // Show all players inline
                playerList = players.map(p => `• **${p.name}** (${p.x}, ${p.y}, ${p.z})`).join('\n');
            } else {
                // Too many players - show count and first 25
                playerList = players.slice(0, 25).map(p => `• **${p.name}**`).join('\n');
                playerList += `\n\n*...and ${players.length - 25} more*`;
            }
            
            const embed = new EmbedBuilder()
                .setTitle(`📋 sm${smNumber} - ${players.length} players`)
                .setDescription(playerList)
                .setColor(0x00FF00)
                .setTimestamp();
            
            await interaction.editReply({ embeds: [embed] });
            
            // Return to lobby
            await this.scanner.goToLobby();
            
        } catch (e) {
            console.error('[CHECK] Error:', e);
            await interaction.editReply({
                embeds: [new EmbedBuilder()
                    .setTitle('❌ Error')
                    .setDescription(`Failed to check sm${smNumber}: ${e.message}`)
                    .setColor(0xFF0000)
                    .setTimestamp()
                ]
            });
        }
    }
    
    async handleAlts(interaction, options) {
        const playerName = options.getString('player').trim();
        const threshold = options.getNumber('threshold') ?? 0.5;
        
        if (threshold < 0 || threshold > 1) {
            await interaction.reply({ 
                content: 'Threshold must be between 0.0 and 1.0', 
                ephemeral: true 
            });
            return;
        }
        
        const { alts, confidence } = this.scanner.altDetector.findPotentialAlts(playerName, threshold);
        
        if (alts.length === 0) {
            await interaction.reply({
                embeds: [new EmbedBuilder()
                    .setTitle(`🔍 No Alts Found`)
                    .setDescription(`No potential alt accounts found for **${playerName}** (threshold: ${threshold})`)
                    .addFields({
                        name: 'Note',
                        value: 'Try lowering the threshold or wait for more data to be collected.',
                        inline: false
                    })
                    .setColor(0x808080)
                    .setTimestamp()
                ]
            });
            return;
        }
        
        const embed = new EmbedBuilder()
            .setTitle(`🎭 Potential Alt Accounts for ${playerName}`)
            .setDescription(`Found ${alts.length} potential alt(s) with confidence ≥ ${(threshold * 100).toFixed(0)}%`)
            .setColor(0xFF6600)
            .setTimestamp();
        
        // Add alt accounts with confidence scores
        for (let i = 0; i < Math.min(alts.length, 15); i++) {
            const alt = alts[i];
            const conf = (confidence[alt] * 100).toFixed(1);
            
            // Get some identifying info
            const report = this.scanner.altDetector.getPlayerReport(alt);
            let deviceInfo = 'Unknown';
            if (report && report.identifiers.buildPlatform) {
                deviceInfo = report.identifiers.buildPlatform;
            }
            
            embed.addFields({
                name: `${i + 1}. ${alt}`,
                value: `Confidence: **${conf}%** | Device: ${deviceInfo}`,
                inline: false
            });
        }
        
        if (alts.length > 15) {
            embed.setFooter({ text: `...and ${alts.length - 15} more. Use /export to see all data.` });
        }
        
        embed.addFields({
            name: 'Detection Methods',
            value: '• Device fingerprint matching\n• Skin hash matching\n• Device ID correlation\n• Marketplace item matching',
            inline: false
        });
        
        await interaction.reply({ embeds: [embed] });
    }
    
    async handleFingerprint(interaction, options) {
        const playerName = options.getString('player').trim();
        
        const report = this.scanner.altDetector.getPlayerReport(playerName);
        
        if (!report) {
            await interaction.reply({
                content: `No fingerprint data available for **${playerName}**. This player hasn't been scanned yet.`,
                ephemeral: true
            });
            return;
        }
        
        const embed = new EmbedBuilder()
            .setTitle(`🔬 Device Fingerprint: ${playerName}`)
            .setDescription(`Detailed identification data for this player`)
            .setColor(0x00AE86)
            .setTimestamp();
        
        // Basic info
        embed.addFields({
            name: '📅 Activity',
            value: `First seen: ${report.firstSeen}\nLast seen: ${report.lastSeen}\nTotal sightings: ${report.totalSightings}`,
            inline: false
        });
        
        // Identifiers
        const ids = report.identifiers;
        let idText = '';
        if (ids.deviceId) idText += `Device ID: \`${ids.deviceId.substr(0, 16)}...\`\n`;
        if (ids.buildPlatform) idText += `Platform: **${ids.buildPlatform}**\n`;
        if (ids.deviceFingerprint) idText += `Fingerprint: \`${ids.deviceFingerprint}\`\n`;
        if (ids.skinHash) idText += `Skin Hash: \`${ids.skinHash}\`\n`;
        if (ids.skinId) idText += `Skin ID: \`${ids.skinId}\`\n`;
        if (ids.personaHash) idText += `Persona Hash: \`${ids.personaHash}\`\n`;
        
        embed.addFields({
            name: '🔑 Identifiers',
            value: idText || 'No identifier data available',
            inline: false
        });
        
        // Servers
        if (report.servers.length > 0) {
            embed.addFields({
                name: '🌐 Servers Seen On',
                value: report.servers.slice(0, 10).join(', ') + (report.servers.length > 10 ? `, +${report.servers.length - 10} more` : ''),
                inline: false
            });
        }
        
        // Skin history
        if (report.skinHistory.length > 1) {
            const skinText = report.skinHistory.slice(0, 3).map(s => 
                `\`${s.hash}\` (${s.skinId || 'custom'})`
            ).join('\n');
            embed.addFields({
                name: '🎨 Skin History',
                value: skinText + (report.skinHistory.length > 3 ? `\n...+${report.skinHistory.length - 3} more` : ''),
                inline: false
            });
        }
        
        // Potential alts
        if (report.potentialAlts.length > 0) {
            const altText = report.potentialAlts.slice(0, 5).map(a => 
                `**${a.username}** (${a.confidence})`
            ).join('\n');
            embed.addFields({
                name: '🎭 Potential Alts',
                value: altText + (report.potentialAlts.length > 5 ? `\n...+${report.potentialAlts.length - 5} more` : ''),
                inline: false
            });
        }
        
        // Recent sightings
        if (report.recentSightings.length > 0) {
            const sightingText = report.recentSightings.map(s => 
                `${s.server} @ ${s.timestamp.split('T')[1].split('.')[0]}`
            ).join('\n');
            embed.addFields({
                name: '📍 Recent Sightings',
                value: sightingText,
                inline: false
            });
        }
        
        await interaction.reply({ embeds: [embed] });
    }
    
    async handleExport(interaction) {
        await interaction.reply({
            embeds: [new EmbedBuilder()
                .setTitle('📦 Exporting Data...')
                .setDescription('Generating alt detection export file...')
                .setColor(0x00AE86)
                .setTimestamp()
            ]
        });
        
        try {
            const exportData = this.scanner.altDetector.exportData();
            
            // Create comprehensive export file
            if (!fs.existsSync(CONFIG.LOG_DIR)) {
                fs.mkdirSync(CONFIG.LOG_DIR, { recursive: true });
            }
            
            const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
            const filename = `${CONFIG.LOG_DIR}/alt_detection_export_${timestamp}.json`;
            
            fs.writeFileSync(filename, JSON.stringify(exportData, null, 2));
            
            // Create summary text file
            const summaryFilename = `${CONFIG.LOG_DIR}/alt_detection_summary_${timestamp}.txt`;
            let summary = `Alt Detection Summary\n`;
            summary += `Generated: ${new Date().toISOString()}\n`;
            summary += `${'='.repeat(60)}\n\n`;
            
            summary += `Total Players Tracked: ${exportData.totalPlayers}\n`;
            summary += `Total Device Fingerprints: ${exportData.totalDeviceFingerprints}\n`;
            summary += `Total Unique Skins: ${exportData.totalSkinHashes}\n`;
            summary += `Device Clusters (potential alt groups): ${exportData.deviceClusters.length}\n`;
            summary += `Skin Clusters (shared skins): ${exportData.skinClusters.length}\n\n`;
            
            summary += `${'='.repeat(60)}\n`;
            summary += `DEVICE CLUSTERS (potential alt accounts)\n`;
            summary += `${'='.repeat(60)}\n\n`;
            
            for (const cluster of exportData.deviceClusters.slice(0, 50)) {
                summary += `Fingerprint: ${cluster.fingerprint}\n`;
                summary += `Accounts (${cluster.count}): ${cluster.usernames.join(', ')}\n`;
                summary += '-'.repeat(40) + '\n';
            }
            
            if (exportData.deviceClusters.length > 50) {
                summary += `\n...and ${exportData.deviceClusters.length - 50} more clusters\n`;
            }
            
            summary += `\n${'='.repeat(60)}\n`;
            summary += `SKIN CLUSTERS (shared skins)\n`;
            summary += `${'='.repeat(60)}\n\n`;
            
            for (const cluster of exportData.skinClusters.slice(0, 30)) {
                summary += `Skin Hash: ${cluster.skinHash}\n`;
                summary += `Users (${cluster.count}): ${cluster.usernames.join(', ')}\n`;
                summary += '-'.repeat(40) + '\n';
            }
            
            if (exportData.skinClusters.length > 30) {
                summary += `\n...and ${exportData.skinClusters.length - 30} more clusters\n`;
            }
            
            fs.writeFileSync(summaryFilename, summary);
            
            // Create embeds and attachments
            const embed = new EmbedBuilder()
                .setTitle('📦 Alt Detection Data Export')
                .setDescription('Export complete!')
                .addFields(
                    { name: 'Total Players', value: `${exportData.totalPlayers}`, inline: true },
                    { name: 'Device Clusters', value: `${exportData.deviceClusters.length}`, inline: true },
                    { name: 'Skin Clusters', value: `${exportData.skinClusters.length}`, inline: true }
                )
                .setColor(0x00FF00)
                .setTimestamp();
            
            const jsonAttachment = new AttachmentBuilder(filename, { name: 'alt_detection_data.json' });
            const summaryAttachment = new AttachmentBuilder(summaryFilename, { name: 'alt_detection_summary.txt' });
            
            await interaction.editReply({
                embeds: [embed],
                files: [jsonAttachment, summaryAttachment]
            });
            
        } catch (e) {
            console.error('[EXPORT] Error:', e);
            await interaction.editReply({
                embeds: [new EmbedBuilder()
                    .setTitle('❌ Export Failed')
                    .setDescription(`Error: ${e.message}`)
                    .setColor(0xFF0000)
                    .setTimestamp()
                ]
            });
        }
    }
    
    formatTimeAgo(timestamp) {
        const seconds = Math.floor((Date.now() - timestamp) / 1000);
        
        if (seconds < 60) return `${seconds}s ago`;
        if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
        if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
        return `${Math.floor(seconds / 86400)}d ago`;
    }
    
    async start() {
        if (!CONFIG.DISCORD_TOKEN || CONFIG.DISCORD_TOKEN === 'YOUR_DISCORD_BOT_TOKEN_HERE') {
            console.error('[DISCORD] Discord bot token not set!');
            console.error('[DISCORD] Please set the DISCORD_TOKEN environment variable.');
            console.error('[DISCORD] If using Railway: Go to your project → Variables → Add DISCORD_TOKEN');
            process.exit(1);
        }
        
        await this.client.login(CONFIG.DISCORD_TOKEN);
    }
}

// ================================
// CLI MODE (for testing without Discord)
// ================================
async function runCLI() {
    const args = process.argv.slice(2);
    const scanner = new LifeboatScanner();
    
    console.log('=== Lifeboat SM Scanner (CLI Mode) ===\n');
    
    if (args[0] === 'find') {
        const targets = args.slice(1);
        if (targets.length === 0) {
            console.log('Usage: node bot.js find <player1> [player2] ...');
            process.exit(1);
        }
        
        console.log(`Searching for: ${targets.join(', ')}\n`);
        
        const result = await scanner.startScan({
            mode: 'find',
            targets,
            continuous: true,
            callback: (update) => {
                if (update.type === 'found') {
                    for (const target of update.targets) {
                        console.log(`\n🎯 FOUND: ${target.name} on sm${target.server}!`);
                        console.log(`   Coords: (${target.x?.toFixed(1)}, ${target.y?.toFixed(1)}, ${target.z?.toFixed(1)})`);
                        console.log(`   Match: ${target.matchType} (searched for: ${target.searchedFor})`);
                    }
                }
            }
        });
        
        console.log('\nScan complete:', result);
        
    } else if (args[0] === 'logall') {
        console.log('Logging all players on all SM servers...\n');
        
        const result = await scanner.startScan({
            mode: 'logall',
            continuous: false
        });
        
        console.log('\nScan complete!');
        console.log(`Servers scanned: ${result.serversScanned}`);
        console.log(`Total players: ${result.totalPlayers}`);
        console.log(`Max SM: sm${result.maxSmFound}`);
        
        // Save to file
        const players = scanner.getAllPlayersLog();
        const filename = `players_${Date.now()}.json`;
        fs.writeFileSync(filename, JSON.stringify(players, null, 2));
        console.log(`\nPlayer data saved to: ${filename}`);
        
    } else {
        console.log('Usage:');
        console.log('  node bot.js find <player1> [player2] ...  - Find specific player(s)');
        console.log('  node bot.js logall                        - Log all players');
        console.log('  node bot.js discord                       - Start Discord bot');
    }
    
    scanner.disconnect();
    process.exit(0);
}

// ================================
// MAIN
// ================================
const args = process.argv.slice(2);

if (args[0] === 'discord') {
    const bot = new DiscordBot();
    bot.start();
} else if (args.length > 0) {
    runCLI();
} else {
    console.log('Lifeboat SM Scanner');
    console.log('===================');
    console.log('');
    console.log('Usage:');
    console.log('  node bot.js discord                       - Start Discord bot');
    console.log('  node bot.js find <player1> [player2] ...  - Find specific player(s)');
    console.log('  node bot.js logall                        - Log all players on all servers');
    console.log('');
    console.log('Make sure to set DISCORD_TOKEN in the config section!');
}
