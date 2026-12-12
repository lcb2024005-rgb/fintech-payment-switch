# =============================================================================
# Hybrid Fraud Detection Model
# =============================================================================
# Combines Isolation Forest (unsupervised anomaly detection) with
# XGBoost (supervised classification) for robust fraud scoring.
# =============================================================================

import logging
import os
from typing import Optional

import joblib
import numpy as np

logger = logging.getLogger(__name__)


class FraudDetectionModel:
    """
    Hybrid fraud detection model combining:
    1. Isolation Forest — anomaly score (unsupervised)
    2. XGBoost Classifier — fraud probability (supervised)

    The final score is a weighted combination of both outputs.
    """

    def __init__(self, model_path: str = "./models"):
        self.model_path = model_path
        self.isolation_forest = None
        self.xgboost_model = None
        self.is_loaded = False
        self.version = "1.0.0"

        # Weights for combining model outputs
        self.if_weight = 0.3   # Isolation Forest contribution
        self.xgb_weight = 0.7  # XGBoost contribution

    def load(self) -> bool:
        """Load pre-trained models from disk."""
        try:
            if_path = os.path.join(self.model_path, "isolation_forest.joblib")
            xgb_path = os.path.join(self.model_path, "xgboost_model.joblib")

            if os.path.exists(if_path) and os.path.exists(xgb_path):
                self.isolation_forest = joblib.load(if_path)
                self.xgboost_model = joblib.load(xgb_path)
                self.is_loaded = True
                logger.info("Models loaded successfully from %s", self.model_path)
                return True
            else:
                logger.warning(
                    "Model files not found at %s. Using fallback rule-based scoring.",
                    self.model_path,
                )
                self.is_loaded = False
                return False

        except Exception as e:
            logger.error("Failed to load models: %s", str(e))
            self.is_loaded = False
            return False

    def extract_features(
        self,
        amount: float,
        ip: str,
        timestamp: Optional[float] = None,
        user_id: Optional[str] = None,
    ) -> np.ndarray:
        """
        Extract numerical features from transaction metadata.

        Features:
        - amount: Raw transaction amount
        - amount_log: Log-transformed amount (reduces skew)
        - hour_of_day: Hour extracted from timestamp (0-23)
        - is_high_amount: Binary flag for high-value transactions (> $5000)
        - is_round_amount: Binary flag for suspiciously round amounts
        - ip_numeric: Numeric hash of IP address (for pattern detection)
        """
        import time

        # Amount features
        amount_log = np.log1p(amount)
        is_high_amount = 1.0 if amount > 5000 else 0.0
        is_round_amount = 1.0 if amount % 100 == 0 and amount > 0 else 0.0

        # Time features
        if timestamp:
            ts = timestamp / 1000 if timestamp > 1e12 else timestamp  # Handle ms vs s
            hour_of_day = float(time.gmtime(ts).tm_hour)
        else:
            hour_of_day = float(time.gmtime().tm_hour)

        is_night = 1.0 if hour_of_day < 6 or hour_of_day > 22 else 0.0

        # IP features (simple numeric hash)
        ip_parts = ip.split(".")
        if len(ip_parts) == 4:
            try:
                ip_numeric = sum(
                    int(part) * (256 ** (3 - i)) for i, part in enumerate(ip_parts)
                )
                ip_numeric = float(ip_numeric) / (256**4)  # Normalize to 0-1
            except ValueError:
                ip_numeric = 0.5
        else:
            ip_numeric = 0.5

        features = np.array(
            [
                amount,
                amount_log,
                hour_of_day,
                is_high_amount,
                is_round_amount,
                is_night,
                ip_numeric,
            ]
        ).reshape(1, -1)

        return features

    def predict(
        self,
        amount: float,
        ip: str = "0.0.0.0",
        timestamp: Optional[float] = None,
        user_id: Optional[str] = None,
    ) -> float:
        """
        Predict fraud probability for a transaction.

        Returns a score between 0.0 (legitimate) and 1.0 (fraudulent).
        """
        features = self.extract_features(amount, ip, timestamp, user_id)

        if self.is_loaded and self.isolation_forest and self.xgboost_model:
            # ── ML Model Scoring ──────────────────────────────────────────
            # Isolation Forest: anomaly score (-1 = anomaly, 1 = normal)
            if_raw = self.isolation_forest.decision_function(features)[0]
            # Convert to 0-1 range (lower raw score = more anomalous)
            if_score = 1.0 / (1.0 + np.exp(if_raw))  # Sigmoid transform

            # XGBoost: fraud probability
            xgb_score = float(self.xgboost_model.predict_proba(features)[0][1])

            # Weighted combination
            combined_score = (self.if_weight * if_score) + (self.xgb_weight * xgb_score)

            # Clamp to [0, 1]
            final_score = float(np.clip(combined_score, 0.0, 1.0))

            logger.debug(
                "ML scoring — IF: %.4f, XGB: %.4f, Combined: %.4f",
                if_score,
                xgb_score,
                final_score,
            )

            return final_score
        else:
            # ── Fallback Rule-Based Scoring ────────────────────────────────
            return self._rule_based_score(amount, ip, timestamp)

    def _rule_based_score(
        self,
        amount: float,
        ip: str,
        timestamp: Optional[float] = None,
    ) -> float:
        """
        Simple rule-based fallback when ML models are not loaded.
        Provides basic heuristic scoring for testing.
        """
        score = 0.0

        # High amount flag
        if amount >= 10000:
            score += 0.4
        elif amount > 5000:
            score += 0.2
        elif amount > 1000:
            score += 0.1

        # Suspiciously round amount
        if amount > 0 and amount % 1000 == 0:
            score += 0.15

        # Night-time transaction
        if timestamp:
            import time
            ts = timestamp / 1000 if timestamp > 1e12 else timestamp
            hour = time.gmtime(ts).tm_hour
            if hour < 5 or hour == 23:
                score += 0.15

        # Private/localhost IP (testing indicator)
        if ip.startswith("192.168.") or ip.startswith("10.") or ip == "127.0.0.1":
            score += 0.05

        return min(score, 1.0)


# Singleton instance
fraud_model = FraudDetectionModel()
