package com.morrison.calculator;

import android.app.Activity;
import android.os.Bundle;
import android.graphics.Color;
import android.graphics.Typeface;
import android.view.Gravity;
import android.view.View;
import android.widget.Button;
import android.widget.GridLayout;
import android.widget.LinearLayout;
import android.widget.TextView;

public class MainActivity extends Activity {
    private TextView display;
    private String expression = "";

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setPadding(16, 32, 16, 16);
        root.setBackgroundColor(Color.rgb(20, 20, 30));

        TextView title = new TextView(this);
        title.setText("Morrison Calculator");
        title.setTextSize(25);
        title.setTextColor(Color.WHITE);
        title.setTypeface(null, Typeface.BOLD);
        title.setGravity(Gravity.CENTER);
        root.addView(title);

        display = new TextView(this);
        display.setText("0");
        display.setTextSize(36);
        display.setTextColor(Color.WHITE);
        display.setGravity(Gravity.RIGHT | Gravity.CENTER_VERTICAL);
        display.setPadding(12, 24, 12, 24);
        root.addView(display);

        GridLayout grid = new GridLayout(this);
        grid.setColumnCount(4);

        String[] keys = {
            "7","8","9","÷",
            "4","5","6","×",
            "1","2","3","−",
            "C","0",".","+",
            "⌫","="
        };

        for (String key : keys) {
            Button button = new Button(this);
            button.setText(key);
            button.setTextSize(20);

            GridLayout.LayoutParams params = new GridLayout.LayoutParams();
            params.width = 0;
            params.height = 76;
            params.columnSpec = GridLayout.spec(GridLayout.UNDEFINED, 1f);
            params.setMargins(3, 3, 3, 3);
            button.setLayoutParams(params);

            button.setOnClickListener(v -> press(key));
            grid.addView(button);
        }

        root.addView(grid);
        setContentView(root);
    }

    private void press(String key) {
        if (key.equals("C")) {
            expression = "";
        } else if (key.equals("⌫")) {
            if (!expression.isEmpty())
                expression = expression.substring(0, expression.length() - 1);
        } else if (key.equals("=")) {
            try {
                double result = new CalculatorParser(expression).parse();
                expression = Double.toString(result);
                if (expression.endsWith(".0"))
                    expression = expression.substring(0, expression.length() - 2);
            } catch (Exception e) {
                expression = "";
                display.setText("Error");
                return;
            }
        } else {
            String value = key.replace("×", "*").replace("÷", "/").replace("−", "-");
            expression += value;
        }

        display.setText(expression.isEmpty() ? "0" : expression);
    }

    private static class CalculatorParser {
        private final String input;
        private int pos = 0;

        CalculatorParser(String input) {
            this.input = input;
        }

        double parse() {
            double value = expression();
            if (pos != input.length() || input.isEmpty())
                throw new IllegalArgumentException();
            return value;
        }

        double expression() {
            double value = term();
            while (pos < input.length()) {
                char op = input.charAt(pos);
                if (op != '+' && op != '-') break;
                pos++;
                double next = term();
                value = op == '+' ? value + next : value - next;
            }
            return value;
        }

        double term() {
            double value = number();
            while (pos < input.length()) {
                char op = input.charAt(pos);
                if (op != '*' && op != '/') break;
                pos++;
                double next = number();
                if (op == '/' && next == 0) throw new ArithmeticException();
                value = op == '*' ? value * next : value / next;
            }
            return value;
        }

        double number() {
            int start = pos;
            if (pos < input.length() && input.charAt(pos) == '-')
                pos++;
            while (pos < input.length() &&
                (Character.isDigit(input.charAt(pos)) || input.charAt(pos) == '.'))
                pos++;
            if (start == pos) throw new IllegalArgumentException();
            return Double.parseDouble(input.substring(start, pos));
        }
    }
}
