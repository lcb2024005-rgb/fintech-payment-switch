# =============================================================================
# Pydantic Schemas — Transaction Models
# =============================================================================
# Request/response models for fraud scoring endpoints.
# =============================================================================

from datetime import datetime, timezone
from typing import Optional

from pydantic import BaseModel, Field


class TransactionInput(BaseModel):
    """Input schema for fraud scoring — represents transaction metadata."""

    payment_id: str = Field(..., description="Internal payment UUID")
    user_id: str = Field(..., description="Sender user UUID")
    amount: float = Field(..., gt=0, le=999999.99, allow_inf_nan=False, description="Transaction amount in dollars")
    currency: str = Field(default="USD", description="Currency code")
    ip: str = Field(default="unknown", description="Client IP address")
    recipient_id: Optional[str] = Field(default=None, description="Recipient user UUID")
    timestamp: Optional[float] = Field(default=None, gt=0, le=4102444800000, allow_inf_nan=False, description="Unix timestamp in milliseconds")


class FraudScore(BaseModel):
    """Output schema for fraud scoring results."""

    payment_id: str = Field(..., description="Internal payment UUID")
    score: float = Field(..., ge=0.0, le=1.0, description="Fraud probability score (0.0 - 1.0)")
    is_fraudulent: bool = Field(..., description="Whether the score exceeds the fraud threshold")
    threshold: float = Field(..., description="Configured fraud threshold")
    action_taken: Optional[str] = Field(
        default=None,
        description="Action taken (e.g., 'ip_blocked' or None)"
    )
    model_version: str = Field(default="1.0.0", description="Model version used for scoring")
    scored_at: str = Field(
        default_factory=lambda: datetime.now(timezone.utc).isoformat(),
        description="ISO 8601 timestamp of scoring"
    )


class HealthResponse(BaseModel):
    """Health check response schema."""

    status: str
    model_loaded: bool
    redis_connected: bool
    database_connected: bool
    worker_running: bool
    uptime_seconds: float
