# =============================================================================
# AI Engine Tests — Fraud Scorer
# =============================================================================

import pytest
import asyncio
from unittest.mock import AsyncMock, patch, MagicMock

# Adjust path for standalone test execution
import sys
import os
sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from src.schemas.transaction import TransactionInput, FraudScore
from src.model.fraud_model import FraudDetectionModel


class TestFraudDetectionModel:
    """Tests for the hybrid fraud detection model."""

    def setup_method(self):
        """Create a fresh model instance for each test."""
        self.model = FraudDetectionModel(model_path="./nonexistent")

    def test_feature_extraction_basic(self):
        """Feature extraction produces correct shape."""
        features = self.model.extract_features(
            amount=100.0,
            ip="192.168.1.1",
            timestamp=1700000000000,  # milliseconds
        )
        assert features.shape == (1, 7), f"Expected shape (1, 7), got {features.shape}"

    def test_feature_extraction_high_amount_flag(self):
        """High amounts (> $5000) set the is_high_amount feature to 1.0."""
        features = self.model.extract_features(amount=10000.0, ip="10.0.0.1")
        # is_high_amount is at index 3
        assert features[0][3] == 1.0

    def test_feature_extraction_low_amount_flag(self):
        """Low amounts (< $5000) set the is_high_amount feature to 0.0."""
        features = self.model.extract_features(amount=100.0, ip="10.0.0.1")
        assert features[0][3] == 0.0

    def test_feature_extraction_round_amount(self):
        """Round amounts (divisible by 100) are flagged."""
        features = self.model.extract_features(amount=5000.0, ip="10.0.0.1")
        # is_round_amount is at index 4
        assert features[0][4] == 1.0

    def test_feature_extraction_non_round_amount(self):
        """Non-round amounts are not flagged."""
        features = self.model.extract_features(amount=5001.50, ip="10.0.0.1")
        assert features[0][4] == 0.0

    def test_rule_based_scoring_low_amount(self):
        """Rule-based fallback gives low score for small transactions."""
        score = self.model._rule_based_score(amount=50.0, ip="8.8.8.8")
        assert 0.0 <= score <= 0.3, f"Expected low score, got {score}"

    def test_rule_based_scoring_high_amount(self):
        """Rule-based fallback gives higher score for large transactions."""
        score = self.model._rule_based_score(amount=15000.0, ip="8.8.8.8")
        assert score >= 0.4, f"Expected high score for $15k, got {score}"

    def test_rule_based_scoring_round_high_amount(self):
        """Rule-based fallback flags round + high amounts strongly."""
        score = self.model._rule_based_score(amount=10000.0, ip="8.8.8.8")
        assert score >= 0.5, f"Expected score >= 0.5 for round $10k, got {score}"

    @pytest.mark.parametrize("amount, expected", [
        (9999.99, 0.20),
        (10000.00, 0.55),  # Includes the round-amount bonus.
        (10000.01, 0.40),
    ])
    def test_high_amount_boundary(self, amount, expected):
        assert self.model._rule_based_score(amount, "8.8.8.8") == pytest.approx(expected)

    def test_predict_without_models_uses_fallback(self):
        """Predict uses rule-based fallback when models are not loaded."""
        assert self.model.is_loaded is False
        score = self.model.predict(amount=100.0, ip="192.168.1.1")
        assert 0.0 <= score <= 1.0

    def test_predict_returns_float(self):
        """Predict always returns a float between 0 and 1."""
        score = self.model.predict(amount=500.0, ip="10.0.0.1", timestamp=1700000000000)
        assert isinstance(score, float)
        assert 0.0 <= score <= 1.0

    def test_model_load_missing_files(self):
        """Load returns False when model files don't exist."""
        result = self.model.load()
        assert result is False
        assert self.model.is_loaded is False


class TestTransactionInput:
    """Tests for Pydantic input validation."""

    def test_valid_transaction(self):
        """Valid transaction input is accepted."""
        tx = TransactionInput(
            payment_id="test-123",
            user_id="user-456",
            amount=100.50,
            ip="192.168.1.1",
        )
        assert tx.payment_id == "test-123"
        assert tx.amount == 100.50

    def test_invalid_negative_amount(self):
        """Negative amounts are rejected by Pydantic validation."""
        with pytest.raises(Exception):
            TransactionInput(
                payment_id="test-123",
                user_id="user-456",
                amount=-50.0,
            )

    def test_zero_amount_rejected(self):
        """Zero amounts are rejected (gt=0 constraint)."""
        with pytest.raises(Exception):
            TransactionInput(
                payment_id="test-123",
                user_id="user-456",
                amount=0.0,
            )

    def test_default_values(self):
        """Default values are applied correctly."""
        tx = TransactionInput(
            payment_id="test-123",
            user_id="user-456",
            amount=100.0,
        )
        assert tx.currency == "USD"
        assert tx.ip == "unknown"
        assert tx.recipient_id is None


class TestFraudScore:
    """Tests for Pydantic output model."""

    def test_valid_fraud_score(self):
        """Valid fraud score output is constructed correctly."""
        score = FraudScore(
            payment_id="test-123",
            score=0.92,
            is_fraudulent=True,
            threshold=0.85,
            action_taken="ip_blocked",
        )
        assert score.is_fraudulent is True
        assert score.action_taken == "ip_blocked"

    def test_score_bounds(self):
        """Score must be between 0.0 and 1.0."""
        with pytest.raises(Exception):
            FraudScore(
                payment_id="test-123",
                score=1.5,  # Invalid — exceeds 1.0
                is_fraudulent=True,
                threshold=0.85,
            )
