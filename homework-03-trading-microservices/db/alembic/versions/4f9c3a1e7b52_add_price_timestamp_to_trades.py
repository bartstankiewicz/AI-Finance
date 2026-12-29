"""add price_timestamp to trades

Revision ID: 4f9c3a1e7b52
Revises: 2b7d9f3e6a41
Create Date: 2026-12-12 12:00:00.000000

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = '4f9c3a1e7b52'
down_revision: Union[str, Sequence[str], None] = '2b7d9f3e6a41'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    """Upgrade schema."""
    op.add_column('Trades', sa.Column('price_timestamp', sa.DateTime(timezone=True), nullable=True))


def downgrade() -> None:
    """Downgrade schema."""
    op.drop_column('Trades', 'price_timestamp')
