"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.locatePoolFT = locatePoolFT;
const tbc = __importStar(require("tbc-lib-js"));
const tbc20_standard_1 = require("../../contract/tbc20-standard");
const tbc20_standard_unlock_1 = require("../tbc20-standard/tbc20-standard-unlock");
const artifacts_1 = require("./artifacts");
/** Locate the unique Pool-owned TBC20 Standard Code output in this Pool transaction. */
function locatePoolFT(poolTx) {
    const poolCode = poolTx.outputs[0];
    if (!poolCode)
        throw new Error('TBC AMM: missing Pool Code at vout 0');
    const { poolCodeHash } = (0, artifacts_1.parsePoolCode)(poolCode.script);
    const holder = Buffer.concat([tbc.crypto.Hash.sha256ripemd160(poolCodeHash), Buffer.from([1])]);
    const matches = [];
    for (const [vout, output] of poolTx.outputs.entries()) {
        if (vout < 2 || output.script?.toBuffer().length !== tbc20_standard_1.TBC20Standard.codeBytes)
            continue;
        try {
            tbc20_standard_1.TBC20Standard.validateCode(output.script);
        }
        catch {
            continue;
        }
        if ((0, tbc20_standard_unlock_1.getTbc20StandardController)(output.script).equals(holder))
            matches.push(vout);
    }
    if (matches.length !== 1) {
        throw new Error(`TBC AMM: expected exactly one Pool FT reserve output, found ${matches.length}`);
    }
    return matches[0];
}
